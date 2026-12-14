package gui

import (
	"image"
	"image/color"
	"sync"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget/material"
)

// ApplePalette holds Google Material Design 3 + Antigravity Design Language tokens for Light and Dark themes.
type ApplePalette struct {
	Dark        bool
	Bg          color.NRGBA
	Sidebar     color.NRGBA
	Card        color.NRGBA
	CardAlt     color.NRGBA
	Track       color.NRGBA
	Border      color.NRGBA
	Text        color.NRGBA
	Muted       color.NRGBA
	Accent      color.NRGBA
	PrimaryBtn  color.NRGBA
	PrimaryTxt  color.NRGBA
	TonalBtn    color.NRGBA
	TonalTxt    color.NRGBA
	Green       color.NRGBA
	Amber       color.NRGBA
	Red         color.NRGBA
	SuccessBg   color.NRGBA
	WarnBg      color.NRGBA
	ErrorBg     color.NRGBA
	SelectedBg  color.NRGBA
	SelectedTxt color.NRGBA
	Selection   color.NRGBA
	SidebarTxt  color.NRGBA
}

// Palette returns Light or Dark Material Design 3 theme color tokens.
func Palette(dark bool) ApplePalette {
	if dark {
		return ApplePalette{
			Dark:        true,
			Bg:          color.NRGBA{R: 0x11, G: 0x13, B: 0x18, A: 0xFF},
			Sidebar:     color.NRGBA{R: 0x16, G: 0x19, B: 0x20, A: 0xFF},
			Card:        color.NRGBA{R: 0x1C, G: 0x20, B: 0x29, A: 0xFF},
			CardAlt:     color.NRGBA{R: 0x24, G: 0x29, B: 0x36, A: 0xFF},
			Track:       color.NRGBA{R: 0x2C, G: 0x32, B: 0x42, A: 0xFF},
			Border:      color.NRGBA{R: 0x2A, G: 0x30, B: 0x3D, A: 0xFF},
			Text:        color.NRGBA{R: 0xE8, G: 0xEB, B: 0xF2, A: 0xFF},
			Muted:       color.NRGBA{R: 0xB4, G: 0xBD, B: 0xCE, A: 0xFF},
			Accent:      color.NRGBA{R: 0x4C, G: 0x8D, B: 0xF6, A: 0xFF},
			PrimaryBtn:  color.NRGBA{R: 0x1A, G: 0x73, B: 0xE8, A: 0xFF},
			PrimaryTxt:  color.NRGBA{R: 0xFF, G: 0xFF, B: 0xFF, A: 0xFF},
			TonalBtn:    color.NRGBA{R: 0x28, G: 0x30, B: 0x42, A: 0xFF},
			TonalTxt:    color.NRGBA{R: 0xE3, G: 0xE6, B: 0xEC, A: 0xFF},
			Green:       color.NRGBA{R: 0x34, G: 0xC7, B: 0x59, A: 0xFF},
			Amber:       color.NRGBA{R: 0xF5, G: 0x9E, B: 0x0B, A: 0xFF},
			Red:         color.NRGBA{R: 0xF2, G: 0x8B, B: 0x82, A: 0xFF},
			SuccessBg:   color.NRGBA{R: 0x34, G: 0xC7, B: 0x59, A: 0x26},
			WarnBg:      color.NRGBA{R: 0xF5, G: 0x9E, B: 0x0B, A: 0x26},
			ErrorBg:     color.NRGBA{R: 0xF2, G: 0x8B, B: 0x82, A: 0x28},
			SelectedBg:  color.NRGBA{R: 0x1B, G: 0x32, B: 0x58, A: 0xFF},
			SelectedTxt: color.NRGBA{R: 0xD3, G: 0xE3, B: 0xFD, A: 0xFF},
			Selection:   color.NRGBA{R: 0x1B, G: 0x32, B: 0x58, A: 0xFF},
			SidebarTxt:  color.NRGBA{R: 0xD3, G: 0xE3, B: 0xFD, A: 0xFF},
		}
	}
	return ApplePalette{
		Dark:        false,
		Bg:          color.NRGBA{R: 0xF8, G: 0xF9, B: 0xFC, A: 0xFF},
		Sidebar:     color.NRGBA{R: 0xF0, G: 0xF2, B: 0xF7, A: 0xFF},
		Card:        color.NRGBA{R: 0xFF, G: 0xFF, B: 0xFF, A: 0xFF},
		CardAlt:     color.NRGBA{R: 0xE9, G: 0xED, B: 0xF5, A: 0xFF},
		Track:       color.NRGBA{R: 0xE1, G: 0xE6, B: 0xF0, A: 0xFF},
		Border:      color.NRGBA{R: 0xDD, G: 0xE2, B: 0xEC, A: 0xFF},
		Text:        color.NRGBA{R: 0x1F, G: 0x24, B: 0x2D, A: 0xFF},
		Muted:       color.NRGBA{R: 0x54, G: 0x5D, B: 0x6E, A: 0xFF},
		Accent:      color.NRGBA{R: 0x1A, G: 0x73, B: 0xE8, A: 0xFF},
		PrimaryBtn:  color.NRGBA{R: 0x1A, G: 0x73, B: 0xE8, A: 0xFF},
		PrimaryTxt:  color.NRGBA{R: 0xFF, G: 0xFF, B: 0xFF, A: 0xFF},
		TonalBtn:    color.NRGBA{R: 0xE9, G: 0xED, B: 0xF5, A: 0xFF},
		TonalTxt:    color.NRGBA{R: 0x1F, G: 0x24, B: 0x2D, A: 0xFF},
		Green:       color.NRGBA{R: 0x1E, G: 0x8E, B: 0x3E, A: 0xFF},
		Amber:       color.NRGBA{R: 0xD9, G: 0x77, B: 0x06, A: 0xFF},
		Red:         color.NRGBA{R: 0xD9, G: 0x30, B: 0x25, A: 0xFF},
		SuccessBg:   color.NRGBA{R: 0x1E, G: 0x8E, B: 0x3E, A: 0x1C},
		WarnBg:      color.NRGBA{R: 0xD9, G: 0x77, B: 0x06, A: 0x1C},
		ErrorBg:     color.NRGBA{R: 0xD9, G: 0x30, B: 0x25, A: 0x1C},
		SelectedBg:  color.NRGBA{R: 0xD3, G: 0xE3, B: 0xFD, A: 0xFF},
		SelectedTxt: color.NRGBA{R: 0x04, G: 0x1E, B: 0x49, A: 0xFF},
		Selection:   color.NRGBA{R: 0xD3, G: 0xE3, B: 0xFD, A: 0xFF},
		SidebarTxt:  color.NRGBA{R: 0x04, G: 0x1E, B: 0x49, A: 0xFF},
	}
}

var (
	cachedShaperOnce sync.Once
	cachedShaper     *text.Shaper
	lightThemeOnce   sync.Once
	darkThemeOnce    sync.Once
	lightTheme       *material.Theme
	darkTheme        *material.Theme
)

func getSystemShaper() *text.Shaper {
	cachedShaperOnce.Do(func() {
		cachedShaper = text.NewShaper(text.WithCollection(LoadSystemFonts()))
	})
	return cachedShaper
}

func buildAppleTheme(dark bool) *material.Theme {
	th := material.NewTheme()
	th.Shaper = getSystemShaper()
	th.TextSize = unit.Sp(16)
	pal := Palette(dark)
	th.Bg = pal.Bg
	th.Fg = pal.Text
	th.ContrastBg = pal.PrimaryBtn
	th.ContrastFg = pal.PrimaryTxt
	return th
}

// NewAppleTheme returns the cached singleton Gio Material theme backed by OS system fonts and M3 palette colors.
func NewAppleTheme(dark bool) (*material.Theme, ApplePalette) {
	pal := Palette(dark)
	if dark {
		darkThemeOnce.Do(func() {
			darkTheme = buildAppleTheme(true)
		})
		return darkTheme, pal
	}
	lightThemeOnce.Do(func() {
		lightTheme = buildAppleTheme(false)
	})
	return lightTheme, pal
}

func fillRect(gtx layout.Context, size image.Point, radius unit.Dp, fill, border color.NRGBA) {
	fillRectStroke(gtx, size, radius, fill, border, 1)
}

func fillRectStroke(gtx layout.Context, size image.Point, radius unit.Dp, fill, border color.NRGBA, strokeWidthDp float32) {
	if size.X <= 0 || size.Y <= 0 {
		return
	}
	r := gtx.Dp(radius)
	if r > size.Y/2 && size.Y > 0 {
		r = size.Y / 2
	}
	if r > size.X/2 && size.X > 0 {
		r = size.X / 2
	}
	rr := clip.UniformRRect(image.Rectangle{Max: size}, r)
	stack := rr.Push(gtx.Ops)
	paint.ColorOp{Color: fill}.Add(gtx.Ops)
	paint.PaintOp{}.Add(gtx.Ops)
	stack.Pop()

	if border.A > 0 && strokeWidthDp > 0 {
		stroke := clip.Stroke{Path: rr.Path(gtx.Ops), Width: float32(gtx.Dp(unit.Dp(strokeWidthDp)))}.Op().Push(gtx.Ops)
		paint.ColorOp{Color: border}.Add(gtx.Ops)
		paint.PaintOp{}.Add(gtx.Ops)
		stroke.Pop()
	}
}
