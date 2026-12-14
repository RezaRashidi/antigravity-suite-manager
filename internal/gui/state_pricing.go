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

var guiModelPricingPresets = []string{
	"claude-opus-4-6",
	"claude-sonnet-4-6",
	"gemini-3.1-pro-high",
	"gemini-2.5-flash",
	"gpt-5.4",
	"gemini-pro-orchestrator",
}

type pricingUIState struct {
	inputIn      widget.Editor
	outputIn     widget.Editor
	cacheIn      widget.Editor
	saveBtn      widget.Clickable
	resetBtn     widget.Clickable
	modelIDIn    widget.Editor
	modelNameIn  widget.Editor
	modelInIn    widget.Editor
	modelOutIn   widget.Editor
	modelCacheIn widget.Editor
	loadModelBtn widget.Clickable
	saveModelBtn widget.Clickable
	resetModBtn  widget.Clickable
	presetBtns   [6]widget.Clickable
	syncedOnce   bool
}

func (p *pricingUIState) init() {
	for _, ed := range []*widget.Editor{
		&p.inputIn, &p.outputIn, &p.cacheIn,
		&p.modelIDIn, &p.modelNameIn, &p.modelInIn, &p.modelOutIn, &p.modelCacheIn,
	} {
		ed.SingleLine = true
	}
	p.syncFromDisk(true)
}

func (p *pricingUIState) loadModelRates(rawID string) bool {
	key := usage.NormalizeModelPriceKey(rawID)
	if key == "" {
		return false
	}
	p.modelIDIn.SetText(key)
	models, _, _, _ := usage.ExportRatesDetailed()
	if r, ok := models[key]; ok {
		p.modelNameIn.SetText(r.Name)
		p.modelInIn.SetText(formatPriceFloat(r.Input))
		p.modelOutIn.SetText(formatPriceFloat(r.Output))
		p.modelCacheIn.SetText(formatPriceFloat(r.CacheRead))
		return true
	}
	if r, ok := usage.ResolveRate(key); ok {
		if strings.TrimSpace(r.Name) != "" {
			p.modelNameIn.SetText(r.Name)
		} else {
			p.modelNameIn.SetText(key)
		}
		p.modelInIn.SetText(formatPriceFloat(r.Input))
		p.modelOutIn.SetText(formatPriceFloat(r.Output))
		p.modelCacheIn.SetText(formatPriceFloat(r.CacheRead))
		return true
	}
	return false
}

func (p *pricingUIState) syncFromDisk(force bool) {
	if p.syncedOnce && !force {
		return
	}
	cfg := usage.LoadPricingFallbackConfig()
	p.inputIn.SetText(formatPriceFloat(cfg.DefaultRate[0]))
	p.outputIn.SetText(formatPriceFloat(cfg.DefaultRate[1]))
	p.cacheIn.SetText(formatPriceFloat(cfg.DefaultRate[2]))
	if strings.TrimSpace(p.modelIDIn.Text()) == "" {
		p.loadModelRates(guiModelPricingPresets[0])
	}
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
	for i := range guiModelPricingPresets {
		if i < len(p.presetBtns) && p.presetBtns[i].Clicked(gtx) {
			p.loadModelRates(guiModelPricingPresets[i])
		}
	}
	if p.loadModelBtn.Clicked(gtx) {
		if !p.loadModelRates(p.modelIDIn.Text()) {
			s.setToast("warn", "", "Model not in catalog yet; enter custom Input/Output/Cache rates and click Save Model Rate", false)
		}
	}
	if p.saveModelBtn.Clicked(gtx) {
		mid := usage.NormalizeModelPriceKey(p.modelIDIn.Text())
		if mid == "" {
			s.setToast("error", "", "Enter a Model ID first (e.g. claude-opus-4-6)", false)
			return
		}
		inVal, err := parsePositivePriceInput(p.modelInIn.Text(), "Model Input")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		outVal, err := parsePositivePriceInput(p.modelOutIn.Text(), "Model Output")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		cacheVal, err := parsePositivePriceInput(p.modelCacheIn.Text(), "Model Cache Read")
		if err != nil {
			s.setToast("error", "", err.Error(), false)
			return
		}
		mName := strings.TrimSpace(p.modelNameIn.Text())
		s.runAsync("Saving model pricing override", func() (string, error) {
			rate := usage.ModelRate{Name: mName, Input: inVal, Output: outVal, CacheRead: cacheVal}
			if err := usage.SaveModelPriceOverride(mid, rate); err != nil {
				return "", err
			}
			syncRouterPost("/api/usage/pricing", map[string]any{
				"action": "set-model", "modelId": mid, "name": mName,
				"input": inVal, "output": outVal, "cacheRead": cacheVal,
			})
			return fmt.Sprintf("Saved %s rate ($%.3g / $%.3g / $%.3g per 1M)", mid, inVal, outVal, cacheVal), nil
		})
	}
	if p.resetModBtn.Clicked(gtx) {
		mid := usage.NormalizeModelPriceKey(p.modelIDIn.Text())
		if mid == "" {
			s.setToast("error", "", "Enter a Model ID to reset its override", false)
			return
		}
		s.runAsync("Resetting model pricing override", func() (string, error) {
			if err := usage.DeleteModelPriceOverride(mid); err != nil {
				return "", err
			}
			syncRouterPost("/api/usage/pricing", map[string]any{"action": "reset-model", "modelId": mid})
			p.loadModelRates(mid)
			return fmt.Sprintf("Reset override for %s (using catalog/fallback rate)", mid), nil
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
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3DividerRow(gtx, pal, false, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
								m3BodyBold(th, pal, "Per-Model Price Overrides (model_prices.json)").Layout,
								appleButton(th, pal, &p.loadModelBtn, "Load Model", false).Layout,
								appleButton(th, pal, &p.saveModelBtn, "Save Model Rate", true).Layout,
								appleButton(th, pal, &p.resetModBtn, "Reset Override", false).Layout,
							)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							var chips []layout.Widget
							for idx, key := range guiModelPricingPresets {
								i := idx
								label := key
								chips = append(chips, appleButton(th, pal, &p.presetBtns[i], label, usage.NormalizeModelPriceKey(p.modelIDIn.Text()) == key).Layout)
							}
							return layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), chips...)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3ResponsiveGrid(gtx, unit.Dp(170), unit.Dp(8), unit.Dp(6),
								func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(m3Sub(th, pal, "Model ID").Layout),
										layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
										layout.Rigid(s.layoutEditor(th, pal, &p.modelIDIn, "claude-opus-4-6")),
									)
								},
								func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(m3Sub(th, pal, "Display Name").Layout),
										layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
										layout.Rigid(s.layoutEditor(th, pal, &p.modelNameIn, "Claude Opus 4.6")),
									)
								},
								func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(m3Sub(th, pal, "In ($/1M)").Layout),
										layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
										layout.Rigid(s.layoutEditor(th, pal, &p.modelInIn, "5.0")),
									)
								},
								func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(m3Sub(th, pal, "Out ($/1M)").Layout),
										layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
										layout.Rigid(s.layoutEditor(th, pal, &p.modelOutIn, "25.0")),
									)
								},
								func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(m3Sub(th, pal, "Cache ($/1M)").Layout),
										layout.Rigid(layout.Spacer{Height: unit.Dp(3)}.Layout),
										layout.Rigid(s.layoutEditor(th, pal, &p.modelCacheIn, "0.5")),
									)
								},
							)
						}),
					)
				})
			}),
		)
	})
}

func writeDefaultModelPricingConfig(input, output, cacheRead float64) error {
	triple := [3]float64{input, output, cacheRead}
	if err := usage.SavePricingFallbackSettings(nil, &triple, nil, false); err != nil {
		return err
	}
	syncRouterPost("/api/usage/pricing", map[string]any{"action": "set-default", "defaultRate": triple})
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
