package gui

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

type pricingUIState struct {
	inputIn    widget.Editor
	outputIn   widget.Editor
	cacheIn    widget.Editor
	saveBtn    widget.Clickable
	resetBtn   widget.Clickable
	syncedOnce bool
}

func (p *pricingUIState) init() {
	for _, ed := range []*widget.Editor{&p.inputIn, &p.outputIn, &p.cacheIn} {
		ed.SingleLine = true
	}
	p.syncFromDisk(true)
}

func (p *pricingUIState) syncFromDisk(force bool) {
	if p.syncedOnce && !force {
		return
	}
	cfg := usage.LoadPricingFallbackConfig()
	p.inputIn.SetText(formatPriceFloat(cfg.DefaultRate[0]))
	p.outputIn.SetText(formatPriceFloat(cfg.DefaultRate[1]))
	p.cacheIn.SetText(formatPriceFloat(cfg.DefaultRate[2]))
	p.syncedOnce = true
}

func formatPriceFloat(v float64) string {
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func parsePositivePriceInput(raw string, label string) (float64, error) {
	s := strings.TrimSpace(strings.TrimPrefix(raw, "$"))
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || v < 0 || v > 10000 {
		return 0, fmt.Errorf("invalid %s price %q (expected 0..10000 USD/1M)", label, raw)
	}
	return v, nil
}

func (s *AppState) syncExpTogglesLocked(expMap map[string]bool) {
	defMap := make(map[string]bool, len(expDefaultsCatalog))
	for _, item := range expDefaultsCatalog {
		defMap[item.id] = item.defaultVal
	}
	for _, ef := range s.expToggles {
		if v, ok := expMap[ef.id]; ok {
			ef.toggle.Value = v
		} else if def, okDef := defMap[ef.id]; okDef {
			ef.toggle.Value = def
		} else {
			ef.toggle.Value = true
		}
	}
}

func (s *AppState) handlePricingEvents(gtx layout.Context) {
	p := &s.pricing
	if p.saveBtn.Clicked(gtx) {
		inVal, err := parsePositivePriceInput(p.inputIn.Text(), "Input")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		outVal, err := parsePositivePriceInput(p.outputIn.Text(), "Output")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		cacheVal, err := parsePositivePriceInput(p.cacheIn.Text(), "Cache Read")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		s.runAsync("Saving default fallback model pricing", func() (string, error) {
			if err := writeDefaultModelPricingConfig(inVal, outVal, cacheVal); err != nil {
				return "", err
			}
			return fmt.Sprintf("Saved default fallback pricing ($%.3g / $%.3g / $%.3g per 1M)", inVal, outVal, cacheVal), nil
		})
	}
	if p.resetBtn.Clicked(gtx) {
		def := usage.DefaultPricingFallbackConfig().DefaultRate
		p.inputIn.SetText(formatPriceFloat(def[0]))
		p.outputIn.SetText(formatPriceFloat(def[1]))
		p.cacheIn.SetText(formatPriceFloat(def[2]))
		s.runAsync("Resetting default fallback pricing", func() (string, error) {
			if err := writeDefaultModelPricingConfig(def[0], def[1], def[2]); err != nil {
				return "", err
			}
			return fmt.Sprintf("Reset default fallback pricing ($%.3g / $%.3g / $%.3g per 1M)", def[0], def[1], def[2]), nil
		})
	}
}

func (s *AppState) layoutDefaultPricingCard(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	p := &s.pricing
	return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
					m3Title(th, pal, "Default Fallback Model Pricing (USD / 1M tokens)").Layout,
					appleButton(th, pal, &p.saveBtn, "Save Pricing", true).Layout,
					appleButton(th, pal, &p.resetBtn, "Reset Defaults", false).Layout,
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(8)}.Layout(gtx,
					m3Sub(th, pal, "Used safely when Fallback Pricing flag is ON and an unlisted/future model appears (zero hardcoded JS prices; overrides also read from model_prices.json).").Layout,
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3ResponsiveGrid(gtx, unit.Dp(150), unit.Dp(8), unit.Dp(6),
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Input ($/1M)").Layout),
							layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
							layout.Rigid(s.layoutEditor(th, pal, &p.inputIn, "2.0")),
						)
					},
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Output ($/1M)").Layout),
							layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
							layout.Rigid(s.layoutEditor(th, pal, &p.outputIn, "12.0")),
						)
					},
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Cache Read ($/1M)").Layout),
							layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
							layout.Rigid(s.layoutEditor(th, pal, &p.cacheIn, "0.2")),
						)
					},
				)
			}),
		)
	})
}

func writeDefaultModelPricingConfig(input, output, cacheRead float64) error {
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(fp); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	cfg, _ := doc["config"].(map[string]any)
	if cfg == nil {
		cfg = map[string]any{}
	}
	pricingObj := map[string]float64{
		"input":     input,
		"output":    output,
		"cacheRead": cacheRead,
	}
	cfg["defaultModelPricing"] = pricingObj
	doc["config"] = cfg
	if err := writeConfigJSONFile(fp, doc); err != nil {
		return err
	}
	usage.InvalidatePricingCache()
	syncRouterPost("/api/experiments", map[string]any{"config": map[string]any{"defaultModelPricing": pricingObj}})
	return nil
}

func readGuiThemePref() (dark bool, ok bool) {
	fp := filepath.Join(paths.ConfigDir(), "gui_prefs.json")
	raw, err := os.ReadFile(fp)
	if err != nil {
		return false, false
	}
	var doc struct {
		Theme string `json:"theme"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return false, false
	}
	switch strings.ToLower(strings.TrimSpace(doc.Theme)) {
	case "dark":
		return true, true
	case "light":
		return false, true
	default:
		return false, false
	}
}

func writeGuiThemePref(dark bool) error {
	fp := filepath.Join(paths.ConfigDir(), "gui_prefs.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(fp); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if dark {
		doc["theme"] = "dark"
	} else {
		doc["theme"] = "light"
	}
	return writeConfigJSONFile(fp, doc)
}

func saveIconThemesFile(acc1, acc2, ide string) error {
	fp := filepath.Join(paths.ConfigDir(), "icon_themes.json")
	return writeConfigJSONFile(fp, map[string]string{
		"app1": acc1,
		"app2": acc2,
		"ide":  ide,
	})
}
