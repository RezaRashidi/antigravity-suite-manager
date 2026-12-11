package shortcut

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
)

type pointF struct {
	x, y float64
}

func pointInPolygon(px, py float64, poly []pointF) bool {
	inside := false
	j := len(poly) - 1
	for i := 0; i < len(poly); i++ {
		xi, yi := poly[i].x, poly[i].y
		xj, yj := poly[j].x, poly[j].y
		if ((yi > py) != (yj > py)) && (px < (xj-xi)*(py-yi)/(yj-yi+1e-12)+xi) {
			inside = !inside
		}
		j = i
	}
	return inside
}

func distSegment(px, py float64, a, b pointF) float64 {
	vx := b.x - a.x
	vy := b.y - a.y
	wx := px - a.x
	wy := py - a.y
	c1 := vx*wx + vy*wy
	if c1 <= 0 {
		return math.Hypot(px-a.x, py-a.y)
	}
	c2 := vx*vx + vy*vy
	if c2 <= c1 {
		return math.Hypot(px-b.x, py-b.y)
	}
	t := c1 / c2
	return math.Hypot(px-(a.x+t*vx), py-(a.y+t*vy))
}

func distToPolygonEdge(px, py float64, poly []pointF) float64 {
	minD := math.Inf(1)
	for i := 0; i < len(poly); i++ {
		j := (i + 1) % len(poly)
		d := distSegment(px, py, poly[i], poly[j])
		if d < minD {
			minD = d
		}
	}
	return minD
}

// scaleRGBABilinear resamples any source image to dstW x dstH using bilinear interpolation
// with premultiplied-alpha weighting so icon edges stay crisp without dark fringes.
func scaleRGBABilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if sw <= 0 || sh <= 0 || dstW <= 0 || dstH <= 0 {
		return dst
	}
	srcNRGBA := image.NewNRGBA(image.Rect(0, 0, sw, sh))
	for y := 0; y < sh; y++ {
		for x := 0; x < sw; x++ {
			srcNRGBA.Set(x, y, color.NRGBAModel.Convert(src.At(sb.Min.X+x, sb.Min.Y+y)))
		}
	}

	sample := func(x, y int) color.NRGBA {
		if x < 0 {
			x = 0
		} else if x >= sw {
			x = sw - 1
		}
		if y < 0 {
			y = 0
		} else if y >= sh {
			y = sh - 1
		}
		return srcNRGBA.NRGBAAt(x, y)
	}

	scaleX := float64(sw) / float64(dstW)
	scaleY := float64(sh) / float64(dstH)
	for y := 0; y < dstH; y++ {
		fy := (float64(y)+0.5)*scaleY - 0.5
		y0 := int(math.Floor(fy))
		wy := fy - float64(y0)
		for x := 0; x < dstW; x++ {
			fx := (float64(x)+0.5)*scaleX - 0.5
			x0 := int(math.Floor(fx))
			wx := fx - float64(x0)

			c00 := sample(x0, y0)
			c10 := sample(x0+1, y0)
			c01 := sample(x0, y0+1)
			c11 := sample(x0+1, y0+1)

			w00 := (1 - wx) * (1 - wy)
			w10 := wx * (1 - wy)
			w01 := (1 - wx) * wy
			w11 := wx * wy

			a00 := float64(c00.A) * w00
			a10 := float64(c10.A) * w10
			a01 := float64(c01.A) * w01
			a11 := float64(c11.A) * w11
			aSum := a00 + a10 + a01 + a11
			if aSum <= 1e-3 {
				dst.SetRGBA(x, y, color.RGBA{})
				continue
			}
			r := (float64(c00.R)*a00 + float64(c10.R)*a10 + float64(c01.R)*a01 + float64(c11.R)*a11) / aSum
			g := (float64(c00.G)*a00 + float64(c10.G)*a10 + float64(c01.G)*a01 + float64(c11.G)*a11) / aSum
			b := (float64(c00.B)*a00 + float64(c10.B)*a10 + float64(c01.B)*a01 + float64(c11.B)*a11) / aSum
			outA := aSum / 255.0
			dst.SetRGBA(x, y, color.RGBA{
				R: uint8(math.Round(r * outA)),
				G: uint8(math.Round(g * outA)),
				B: uint8(math.Round(b * outA)),
				A: uint8(math.Round(aSum)),
			})
		}
	}
	return dst
}

func blendPixelFloat(img *image.RGBA, x, y int, r, g, b, a float64) {
	if a <= 0 {
		return
	}
	if a > 1 {
		a = 1
	}
	bg := img.RGBAAt(x, y)
	da := float64(bg.A) / 255.0
	// Premultiplied source-over onto premultiplied dst
	outA := a + da*(1-a)
	outR := r*a + float64(bg.R)*(1-a)
	outG := g*a + float64(bg.G)*(1-a)
	outB := b*a + float64(bg.B)*(1-a)
	img.SetRGBA(x, y, color.RGBA{
		R: uint8(math.Min(255, math.Round(outR))),
		G: uint8(math.Min(255, math.Round(outG))),
		B: uint8(math.Min(255, math.Round(outB))),
		A: uint8(math.Min(255, math.Round(outA*255.0))),
	})
}

// RenderPlainIconImage decodes and scales the embedded Antigravity master icon cleanly to 256x256.
func RenderPlainIconImage() (image.Image, error) {
	base, err := png.Decode(bytes.NewReader(suiteassets.MasterIconPNG))
	if err != nil {
		return nil, err
	}
	return scaleRGBABilinear(base, 256, 256), nil
}

// RenderTurboIconImage decodes the Antigravity icon and composites a crisp,
// circle-free Material lightning bolt with a tight dark knockout contour.
func RenderTurboIconImage() (image.Image, error) {
	canvas, err := RenderPlainIconImage()
	if err != nil {
		return nil, err
	}
	const sz = 256
	rgba, ok := canvas.(*image.RGBA)
	if !ok {
		rgba = scaleRGBABilinear(canvas, sz, sz)
	}
	canvasImg := rgba

	// Sleek, dynamic Google Material Flash / Thunderbolt silhouette in the lower-right,
	// without any enclosing circle background.
	bolt := []pointF{
		{0.69 * sz, 0.23 * sz},
		{0.89 * sz, 0.23 * sz},
		{0.73 * sz, 0.51 * sz},
		{0.93 * sz, 0.51 * sz},
		{0.53 * sz, 0.96 * sz},
		{0.64 * sz, 0.62 * sz},
		{0.46 * sz, 0.62 * sz},
	}

	const ss = 4 // 4x4 SSAA = 16 subsamples/pixel for razor-sharp edges
	const outlineW = 5.0
	const shadowOffX, shadowOffY = 2.5, 4.5

	for y := 0; y < sz; y++ {
		for x := 0; x < sz; x++ {
			// Skip far away pixels quickly using bounding box
			if float64(x) < 0.36*sz || float64(y) < 0.14*sz {
				continue
			}

			var sumR, sumG, sumB, sumA float64
			for sy := 0; sy < ss; sy++ {
				for sx := 0; sx < ss; sx++ {
					px := float64(x) + (float64(sx)+0.5)/float64(ss)
					py := float64(y) + (float64(sy)+0.5)/float64(ss)

					if pointInPolygon(px, py, bolt) {
						t := math.Max(0, math.Min(1, (py-0.23*sz)/(0.73*sz)))
						// Crisp warm amber-gold gradient (#FFE14D -> #FF8A00) with subtle bright edge rim
						edgeDist := distToPolygonEdge(px, py, bolt)
						r := 255.0
						g := 228.0 - 84.0*t
						b := 68.0 - 58.0*t
						if edgeDist < 1.3 {
							// Subtle top/left highlight bevel for glass polish
							r = 255.0
							g = math.Min(255.0, g+24.0)
							b = math.Min(255.0, b+55.0)
						}
						sumR += r
						sumG += g
						sumB += b
						sumA += 1.0
					} else {
						edgeDist := distToPolygonEdge(px, py, bolt)
						if edgeDist <= outlineW {
							// Tight dark cutout halo (#0B0F19) separates bolt from bright logo
							sumR += 11.0
							sumG += 15.0
							sumB += 25.0
							sumA += 0.95
						} else if distToPolygonEdge(px-shadowOffX, py-shadowOffY, bolt) <= outlineW+4.0 || pointInPolygon(px-shadowOffX, py-shadowOffY, bolt) {
							// Soft ambient drop shadow beneath the bolt
							dShadow := distToPolygonEdge(px-shadowOffX, py-shadowOffY, bolt)
							shAlpha := math.Max(0, 1.0-dShadow/(outlineW+4.0)) * 0.36
							if shAlpha > 0 {
								sumR += 6.0
								sumG += 10.0
								sumB += 18.0
								sumA += shAlpha
							}
						}
					}
				}
			}

			samples := float64(ss * ss)
			covA := sumA / samples
			if covA > 0.004 {
				// Recover un-premultiplied sample average color cleanly
				avgR := sumR / sumA
				avgG := sumG / sumA
				avgB := sumB / sumA
				blendPixelFloat(canvasImg, x, y, avgR, avgG, avgB, covA)
			}
		}
	}
	return canvasImg, nil
}

// RenderTurboIconSized returns a bilinearly scaled RGBA image of the Turbo icon at sz x sz pixels.
func RenderTurboIconSized(sz int) (*image.RGBA, error) {
	img, err := RenderTurboIconImage()
	if err != nil {
		return nil, err
	}
	if sz <= 0 {
		sz = 128
	}
	return scaleRGBABilinear(img, sz, sz), nil
}
