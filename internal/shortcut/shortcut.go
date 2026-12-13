// Package shortcut generates Desktop/Start Menu entries and renders Turbo lightning badge icons.
package shortcut

import (
	"bytes"
	"image"
	"image/png"
	"os"
	"path/filepath"

	"github.com/sergeymakinen/go-ico"
)

// Options controls which shortcuts to create or remove.
type Options struct {
	AppDir       string
	IDEDir       string
	TurboExe     string
	Desktop      bool
	Menu         bool
	Remove       bool
	SkipExisting bool
}

func writeICOFromImage(destICO string, img image.Image, overwrite bool) error {
	if !overwrite {
		if st, err := os.Stat(destICO); err == nil && st.Size() >= 1000 {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(destICO), 0o755); err != nil {
		return err
	}
	frames := []image.Image{
		scaleRGBABilinear(img, 256, 256),
		scaleRGBABilinear(img, 48, 48),
		scaleRGBABilinear(img, 32, 32),
		scaleRGBABilinear(img, 16, 16),
	}
	var buf bytes.Buffer
	if err := ico.EncodeAll(&buf, frames); err != nil {
		return err
	}
	return os.WriteFile(destICO, buf.Bytes(), 0o644)
}

func writePNGFromImage(destPNG string, img image.Image, overwrite bool) error {
	if !overwrite {
		if _, err := os.Stat(destPNG); err == nil {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(destPNG), 0o755); err != nil {
		return err
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return err
	}
	return os.WriteFile(destPNG, buf.Bytes(), 0o644)
}

// EnsureICO writes the embedded Antigravity Turbo lightning .ico file cleanly.
func EnsureICO(destICO string) error {
	return EnsureTurboICO(destICO, true)
}

// EnsurePNG writes the embedded Antigravity Turbo lightning .png icon for Linux .desktop entries.
func EnsurePNG(destPNG string) error {
	return EnsureTurboPNG(destPNG, true)
}

// EnsureTurboICO writes the Turbo lightning .ico icon.
func EnsureTurboICO(destICO string, overwrite bool) error {
	img, err := RenderTurboIconImage()
	if err != nil {
		return err
	}
	return writeICOFromImage(destICO, img, overwrite)
}

// EnsureTurboPNG writes the Turbo lightning .png icon.
func EnsureTurboPNG(destPNG string, overwrite bool) error {
	img, err := RenderTurboIconImage()
	if err != nil {
		return err
	}
	return writePNGFromImage(destPNG, img, overwrite)
}

// EnsurePlainICO writes the plain Antigravity (non-Turbo) .ico icon.
func EnsurePlainICO(destICO string, overwrite bool) error {
	img, err := RenderPlainIconImage()
	if err != nil {
		return err
	}
	return writeICOFromImage(destICO, img, overwrite)
}

// EnsurePlainPNG writes the plain Antigravity (non-Turbo) .png icon.
func EnsurePlainPNG(destPNG string, overwrite bool) error {
	img, err := RenderPlainIconImage()
	if err != nil {
		return err
	}
	return writePNGFromImage(destPNG, img, overwrite)
}
