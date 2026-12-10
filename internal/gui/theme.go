package gui

import (
	"image"
	"image/color"

	"gioui.org/font"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget"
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

func NewAppleTheme(dark bool) (*material.Theme, ApplePalette) {
	th := material.NewTheme()
	th.Shaper = text.NewShaper(text.WithCollection(LoadSystemFonts()))
	th.TextSize = unit.Sp(16)
	pal := Palette(dark)
	th.Bg = pal.Bg
	th.Fg = pal.Text
	th.ContrastBg = pal.PrimaryBtn
	th.ContrastFg = pal.PrimaryTxt
	return th, pal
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

// appleCard renders a full-width Material Design 3 surface container card with soft rounded corners and subtle 1dp hairline border.
func appleCard(gtx layout.Context, pal ApplePalette, pad unit.Dp, w layout.Widget) layout.Dimensions {
	return layout.Inset{Bottom: unit.Dp(14)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		if gtx.Constraints.Max.X > 0 {
			gtx.Constraints.Min.X = gtx.Constraints.Max.X
		}
		macro := op.Record(gtx.Ops)
		dims := layout.UniformInset(pad).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			if gtx.Constraints.Max.X > 0 {
				gtx.Constraints.Min.X = gtx.Constraints.Max.X
			}
			return w(gtx)
		})
		call := macro.Stop()
		fillRect(gtx, dims.Size, unit.Dp(14), pal.Card, pal.Border)
		call.Add(gtx.Ops)
		return dims
	})
}

// appleRowBox renders a clean M3 list row with subtle background contrast inside a card or standalone.
func appleRowBox(gtx layout.Context, pal ApplePalette, w layout.Widget) layout.Dimensions {
	return layout.Inset{Bottom: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		macro := op.Record(gtx.Ops)
		dims := layout.Inset{Top: unit.Dp(9), Bottom: unit.Dp(9), Left: unit.Dp(12), Right: unit.Dp(12)}.Layout(gtx, w)
		call := macro.Stop()
		fillRect(gtx, dims.Size, unit.Dp(10), pal.CardAlt, color.NRGBA{})
		call.Add(gtx.Ops)
		return dims
	})
}

// m3DividerRow renders a flat list item separated cleanly by a 1dp bottom hairline divider (zero box-in-box clutter).
func m3DividerRow(gtx layout.Context, pal ApplePalette, isLast bool, w layout.Widget) layout.Dimensions {
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(8)}.Layout(gtx, w)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if isLast {
				return layout.Dimensions{}
			}
			h := gtx.Dp(1)
			if h < 1 {
				h = 1
			}
			sz := image.Point{X: gtx.Constraints.Max.X, Y: h}
			fillRectStroke(gtx, sz, 0, pal.Border, color.NRGBA{}, 0)
			return layout.Dimensions{Size: sz}
		}),
	)
}

// m3TonalPill renders an M3 rounded tonal status badge.
func m3TonalPill(gtx layout.Context, th *material.Theme, bg, fg color.NRGBA, textStr string) layout.Dimensions {
	macro := op.Record(gtx.Ops)
	dims := layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(4), Left: unit.Dp(12), Right: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		lbl := material.Caption(th, textStr)
		lbl.TextSize = unit.Sp(13.5)
		lbl.Font.Weight = font.Medium
		lbl.Color = fg
		return lbl.Layout(gtx)
	})
	call := macro.Stop()
	fillRectStroke(gtx, dims.Size, unit.Dp(999), bg, color.NRGBA{}, 0)
	call.Add(gtx.Ops)
	return dims
}

func m3TonalPillWidget(th *material.Theme, bg, fg color.NRGBA, textStr string) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		return m3TonalPill(gtx, th, bg, fg, textStr)
	}
}

// m3SelectableCard renders a clickable instance/option card with clear active/selected outline and tonal fill.
func m3SelectableCard(gtx layout.Context, pal ApplePalette, clk *widget.Clickable, selected bool, w layout.Widget) layout.Dimensions {
	return layout.Inset{Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return material.Clickable(gtx, clk, func(gtx layout.Context) layout.Dimensions {
			macro := op.Record(gtx.Ops)
			dims := layout.Inset{Top: unit.Dp(12), Bottom: unit.Dp(12), Left: unit.Dp(14), Right: unit.Dp(14)}.Layout(gtx, w)
			call := macro.Stop()
			bg := pal.Card
			border := pal.Border
			var stroke float32 = 1
			if selected {
				bg = pal.SelectedBg
				border = pal.Accent
				stroke = 1.6
			} else if clk.Hovered() {
				bg = pal.CardAlt
			}
			fillRectStroke(gtx, dims.Size, unit.Dp(12), bg, border, stroke)
			call.Add(gtx.Ops)
			return dims
		})
	})
}

type m3SegTab struct {
	Click  *widget.Clickable
	Label  string
	Active bool
}

// m3SegmentedTabs renders a Material 3 connected segmented tab control cleanly separated from action buttons.
func m3SegmentedTabs(gtx layout.Context, th *material.Theme, pal ApplePalette, tabs []m3SegTab) layout.Dimensions {
	macro := op.Record(gtx.Ops)
	dims := layout.UniformInset(unit.Dp(3)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		children := make([]layout.FlexChild, 0, len(tabs))
		for i := range tabs {
			tab := tabs[i]
			children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return material.Clickable(gtx, tab.Click, func(gtx layout.Context) layout.Dimensions {
					m := op.Record(gtx.Ops)
					d := layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(8), Left: unit.Dp(18), Right: unit.Dp(18)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						txt := tab.Label
						if tab.Active {
							txt = "✓ " + txt
						}
						lbl := material.Body2(th, txt)
						lbl.TextSize = unit.Sp(15)
						lbl.Font.Weight = font.Medium
						if tab.Active {
							lbl.Color = pal.SelectedTxt
						} else {
							lbl.Color = pal.Muted
						}
						return lbl.Layout(gtx)
					})
					c := m.Stop()
					if tab.Active {
						fillRectStroke(gtx, d.Size, unit.Dp(999), pal.SelectedBg, pal.Accent, 1)
					} else if tab.Click.Hovered() {
						fillRectStroke(gtx, d.Size, unit.Dp(999), pal.CardAlt, color.NRGBA{}, 0)
					}
					c.Add(gtx.Ops)
					return d
				})
			}))
		}
		return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx, children...)
	})
	call := macro.Stop()
	fillRectStroke(gtx, dims.Size, unit.Dp(999), pal.Track, pal.Border, 1)
	call.Add(gtx.Ops)
	return dims
}

func appleButton(th *material.Theme, pal ApplePalette, clk *widget.Clickable, label string, primary bool) material.ButtonStyle {
	b := material.Button(th, clk, label)
	b.CornerRadius = unit.Dp(16)
	b.TextSize = unit.Sp(14.5)
	b.Inset = layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(8), Left: unit.Dp(14), Right: unit.Dp(14)}
	if primary {
		b.Background = pal.PrimaryBtn
		b.Color = pal.PrimaryTxt
	} else {
		b.Background = pal.TonalBtn
		b.Color = pal.TonalTxt
	}
	return b
}

func withSel(l material.LabelStyle, pal ApplePalette, st *widget.Selectable) material.LabelStyle {
	if st != nil {
		l.State = st
		l.SelectionColor = pal.Selection
	}
	return l
}

// m3WrapRow arranges rigid child widgets horizontally at their intrinsic single-line width, wrapping cleanly onto new rows when constrained.
func m3WrapRow(gtx layout.Context, hGap, vGap unit.Dp, items ...layout.Widget) layout.Dimensions {
	maxW := gtx.Constraints.Max.X
	if maxW <= 0 {
		maxW = gtx.Dp(600)
	}
	gapX := gtx.Dp(hGap)
	gapY := gtx.Dp(vGap)

	type recItem struct {
		call op.CallOp
		size image.Point
	}
	var rows [][]recItem
	var curRow []recItem
	curW := 0

	for _, w := range items {
		if w == nil {
			continue
		}
		cg := gtx
		cg.Constraints.Min = image.Point{}
		cg.Constraints.Max.X = maxW
		m := op.Record(gtx.Ops)
		dims := w(cg)
		c := m.Stop()
		if dims.Size.X == 0 && dims.Size.Y == 0 {
			continue
		}
		needW := dims.Size.X
		if len(curRow) > 0 {
			needW += gapX
		}
		if len(curRow) > 0 && curW+needW > maxW {
			rows = append(rows, curRow)
			curRow = []recItem{{call: c, size: dims.Size}}
			curW = dims.Size.X
		} else {
			curRow = append(curRow, recItem{call: c, size: dims.Size})
			curW += needW
		}
	}
	if len(curRow) > 0 {
		rows = append(rows, curRow)
	}
	if len(rows) == 0 {
		return layout.Dimensions{}
	}

	y := 0
	maxUsedW := 0
	for ri, row := range rows {
		rowH := 0
		rowW := 0
		for ii, it := range row {
			if it.size.Y > rowH {
				rowH = it.size.Y
			}
			rowW += it.size.X
			if ii > 0 {
				rowW += gapX
			}
		}
		if rowW > maxUsedW {
			maxUsedW = rowW
		}
		x := 0
		for _, it := range row {
			yOff := y + (rowH-it.size.Y)/2
			st := op.Offset(image.Pt(x, yOff)).Push(gtx.Ops)
			it.call.Add(gtx.Ops)
			st.Pop()
			x += it.size.X + gapX
		}
		y += rowH
		if ri < len(rows)-1 {
			y += gapY
		}
	}
	return layout.Dimensions{Size: image.Point{X: maxUsedW, Y: y}}
}

// m3ResponsiveGrid lays items in equal-width columns derived from minColW, keeping uniform row heights across columns.
func m3ResponsiveGrid(gtx layout.Context, minColW, hGap, vGap unit.Dp, items ...layout.Widget) layout.Dimensions {
	if len(items) == 0 {
		return layout.Dimensions{}
	}
	maxW := gtx.Constraints.Max.X
	if maxW <= 0 {
		maxW = gtx.Dp(600)
	}
	gapX := gtx.Dp(hGap)
	gapY := gtx.Dp(vGap)
	minPx := gtx.Dp(minColW)
	if minPx <= 0 {
		minPx = gtx.Dp(180)
	}
	cols := (maxW + gapX) / (minPx + gapX)
	if cols < 1 {
		cols = 1
	}
	if cols > len(items) {
		cols = len(items)
	}
	colW := (maxW - (cols-1)*gapX) / cols
	if colW < 1 {
		colW = maxW
	}

	y := 0
	for start := 0; start < len(items); start += cols {
		end := start + cols
		if end > len(items) {
			end = len(items)
		}
		type cell struct {
			call op.CallOp
			size image.Point
		}
		cells := make([]cell, 0, end-start)
		rowH := 0
		for idx := start; idx < end; idx++ {
			cg := gtx
			cg.Constraints.Min.X = colW
			cg.Constraints.Max.X = colW
			m := op.Record(gtx.Ops)
			dims := items[idx](cg)
			c := m.Stop()
			if dims.Size.Y > rowH {
				rowH = dims.Size.Y
			}
			cells = append(cells, cell{call: c, size: dims.Size})
		}
		for ci, ce := range cells {
			x := ci * (colW + gapX)
			st := op.Offset(image.Pt(x, y)).Push(gtx.Ops)
			ce.call.Add(gtx.Ops)
			st.Pop()
		}
		y += rowH
		if end < len(items) {
			y += gapY
		}
	}
	return layout.Dimensions{Size: image.Point{X: maxW, Y: y}}
}

func m3Title(th *material.Theme, pal ApplePalette, txt string) material.LabelStyle {
	l := material.Body1(th, txt)
	l.TextSize = unit.Sp(18)
	l.Font.Weight = font.Bold
	l.Color = pal.Text
	return l
}

func m3Body(th *material.Theme, pal ApplePalette, txt string) material.LabelStyle {
	l := material.Body2(th, txt)
	l.TextSize = unit.Sp(16)
	l.Color = pal.Text
	return l
}

func m3BodyBold(th *material.Theme, pal ApplePalette, txt string) material.LabelStyle {
	l := material.Body2(th, txt)
	l.TextSize = unit.Sp(16)
	l.Font.Weight = font.SemiBold
	l.Color = pal.Text
	return l
}

func m3Sub(th *material.Theme, pal ApplePalette, txt string) material.LabelStyle {
	l := material.Caption(th, txt)
	l.TextSize = unit.Sp(14.5)
	l.Color = pal.Muted
	return l
}

// m3FloatingToast renders a floating bottom-right Material Design 3 snackbar without shifting page layout.
func m3FloatingToast(gtx layout.Context, th *material.Theme, pal ApplePalette, kind, txt string, closeClk *widget.Clickable) layout.Dimensions {
	accent := pal.Accent
	badgeBg := pal.SelectedBg
	tag := "INFO"
	switch kind {
	case "success":
		accent = pal.Green
		badgeBg = pal.SuccessBg
		tag = "OK"
	case "warning":
		accent = pal.Amber
		badgeBg = pal.WarnBg
		tag = "NOTICE"
	case "error":
		accent = pal.Red
		badgeBg = pal.ErrorBg
		tag = "ERROR"
	}
	bg := pal.CardAlt
	if !pal.Dark {
		bg = pal.Card
	}
	macro := op.Record(gtx.Ops)
	dims := layout.Inset{Top: unit.Dp(10), Bottom: unit.Dp(10), Left: unit.Dp(14), Right: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3TonalPill(gtx, th, badgeBg, accent, tag)
			}),
			layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				l := m3BodyBold(th, pal, txt)
				l.TextSize = unit.Sp(15)
				l.Color = pal.Text
				return l.Layout(gtx)
			}),
			layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				b := appleButton(th, pal, closeClk, "Dismiss", false)
				b.TextSize = unit.Sp(13.5)
				b.Inset = layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(6), Left: unit.Dp(12), Right: unit.Dp(12)}
				return b.Layout(gtx)
			}),
		)
	})
	call := macro.Stop()
	fillRectStroke(gtx, dims.Size, unit.Dp(14), bg, accent, 1.4)
	call.Add(gtx.Ops)
	return dims
}

func appleDangerButton(th *material.Theme, pal ApplePalette, clk *widget.Clickable, label string) material.ButtonStyle {
	b := appleButton(th, pal, clk, label, false)
	b.Background = pal.ErrorBg
	b.Color = pal.Red
	return b
}
