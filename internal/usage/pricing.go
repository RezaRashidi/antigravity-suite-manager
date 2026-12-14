// Package usage provides incremental JSONL usage indexing, bounded turn telemetry, and boundary-safe model pricing.
package usage

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// ModelRate defines USD per 1M tokens and context limits for a model family.
type ModelRate struct {
	Name         string  `json:"name"`
	Input        float64 `json:"input"`
	Output       float64 `json:"output"`
	CacheRead    float64 `json:"cache_read"`
	ContextLimit int     `json:"context_limit"`
}

// PlaceholderNames maps internal host placeholders to canonical model names.
var PlaceholderNames = map[string]string{
	"model_placeholder_m18":                  "gemini-3-flash",
	"model_placeholder_m19":                  "tab_flash_lite_preview",
	"model_placeholder_m21":                  "gemini-3.1-flash-image",
	"model_placeholder_m28":                  "tab_jump_flash_lite_preview",
	"model_placeholder_m50":                  "gemini-3.1-flash-lite",
	"model_placeholder_m198":                 "gemini-3.5-flash-lite",
	"model_placeholder_m322":                 "gemini-3.8-flash-tiered",
	"model_placeholder_m400":                 "claude-opus-5-5-low",
	"model_placeholder_m401":                 "claude-opus-5-5-medium",
	"model_placeholder_m402":                 "claude-opus-5-5-high",
	"model_placeholder_m403":                 "claude-sonnet-5-5-low",
	"model_placeholder_m404":                 "claude-sonnet-5-5-medium",
	"model_placeholder_m405":                 "claude-sonnet-5-5-high",
	"model_placeholder_m470":                 "gemini-nano-banana-3",
	"model_placeholder_m525":                 "gemini-4-hydrogen-high",
	"model_placeholder_m526":                 "gemini-4-hydrogen-medium",
	"model_placeholder_m527":                 "gemini-4-hydrogen-low",
	"model_placeholder_m528":                 "gemini-4-hydrogen-xhigh",
	"model_placeholder_m529":                 "gemini-4-hydrogen-minimal",
	"model_placeholder_m530":                 "gemini-4-hydrogen-high",
	"model_placeholder_m531":                 "gemini-4-hydrogen-xhigh",
	"model_placeholder_m532":                 "gemini-4-neon-high",
	"model_placeholder_m533":                 "gemini-4-neon-medium",
	"model_placeholder_m534":                 "gemini-4-neon-low",
	"model_placeholder_m535":                 "gemini-4-neon-xhigh",
	"model_placeholder_m417":                 "gemini-4-argon",
	"model_placeholder_m418":                 "gemini-4-argon-low",
	"model_placeholder_m419":                 "gemini-4-argon-high",
	"model_placeholder_m427":                 "gemini-4-carbon-high",
	"model_placeholder_m437":                 "gemini-4-carbon-medium",
	"model_placeholder_m438":                 "gemini-4-carbon-low",
	"model_placeholder_m537":                 "gemini-pro-orchestrator-neon",
	"model_placeholder_m578":                 "gemini-4-hydrogen-sonar",
	"model_placeholder_m667":                 "gemini-pro-orchestrator",
	"model_placeholder_m669":                 "gemini-flash-worker-agy",
	"model_placeholder_m681":                 "gemini-pro-orchestrator-argon",
	"model_google_gemini_2_5_flash":          "gemini-2.5-flash",
	"model_google_gemini_2_5_flash_lite":     "gemini-2.5-flash-lite",
	"model_google_gemini_2_5_flash_thinking": "gemini-2.5-flash-thinking",
}

var defaultRates = map[string]ModelRate{
	"gemini-2.5-pro":                {Name: "Gemini 2.5 Pro", Input: 1.25, Output: 10.0, CacheRead: 0.3125, ContextLimit: 1048576},
	"gemini-2.5-flash":              {Name: "Gemini 2.5 Flash", Input: 0.3, Output: 2.5, CacheRead: 0.075, ContextLimit: 1048576},
	"gemini-2.5-flash-lite":         {Name: "Gemini 2.5 Flash Lite", Input: 0.1, Output: 0.4, CacheRead: 0.025, ContextLimit: 1048576},
	"gemini-3-pro":                  {Name: "Gemini 3 Pro", Input: 2.0, Output: 12.0, CacheRead: 0.2, ContextLimit: 1048576},
	"gemini-3.5-flash":              {Name: "Gemini 3.5 Flash", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-3.8-flash":              {Name: "Gemini 3.8 Flash", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-4-carbon":               {Name: "Gemini 4 Carbon", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-4-argon":                {Name: "Gemini 4 Argon", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-4-hydrogen":             {Name: "Gemini 4 Hydrogen", Input: 2.0, Output: 12.0, CacheRead: 0.2, ContextLimit: 1048576},
	"gemini-4-neon":                 {Name: "Gemini 4 Neon", Input: 2.0, Output: 12.0, CacheRead: 0.2, ContextLimit: 1048576},
	"gemini-pro-orchestrator-neon":  {Name: "Orchestrator (Neon)", Input: 2.0, Output: 12.0, CacheRead: 0.2, ContextLimit: 1048576},
	"gemini-pro-orchestrator-argon": {Name: "Orchestrator (Argon)", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-pro-orchestrator":       {Name: "Orchestrator (Carbon)", Input: 0.5, Output: 3.0, CacheRead: 0.05, ContextLimit: 1048576},
	"gemini-flash-worker-agy":       {Name: "Gemini 4 Hydrogen (Orchestrator)", Input: 2.0, Output: 12.0, CacheRead: 0.2, ContextLimit: 1048576},
	"claude-sonnet-4-5":             {Name: "Claude Sonnet 4.5", Input: 3.0, Output: 15.0, CacheRead: 0.3, ContextLimit: 200000},
	"claude-sonnet-4-6":             {Name: "Claude Sonnet 4.6", Input: 3.0, Output: 15.0, CacheRead: 0.3, ContextLimit: 200000},
	"claude-sonnet-5-5":             {Name: "Claude Sonnet 5.5", Input: 3.0, Output: 15.0, CacheRead: 0.3, ContextLimit: 200000},
	"claude-opus-4-5":               {Name: "Claude Opus 4.5", Input: 5.0, Output: 25.0, CacheRead: 0.5, ContextLimit: 200000},
	"claude-opus-4-6":               {Name: "Claude Opus 4.6", Input: 5.0, Output: 25.0, CacheRead: 0.5, ContextLimit: 200000},
	"claude-opus-5-5":               {Name: "Claude Opus 5.5", Input: 5.0, Output: 25.0, CacheRead: 0.5, ContextLimit: 1000000},
	"claude-haiku-4-5":              {Name: "Claude Haiku 4.5", Input: 1.0, Output: 5.0, CacheRead: 0.1, ContextLimit: 200000},
	"gpt-5.6-sol":                   {Name: "GPT-5.6 Sol", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-5.6-terra":                 {Name: "GPT-5.6 Terra", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-5.6-luna":                  {Name: "GPT-5.6 Luna", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-5.5-codex":                 {Name: "GPT-5.5 Codex", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-5.5":                       {Name: "GPT-5.5", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-5.4":                       {Name: "GPT-5.4", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-5.4-codex":                 {Name: "GPT-5.4 Codex", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-5.4-mini":                  {Name: "GPT-5.4 Mini", Input: 0.4, Output: 2.0, CacheRead: 0.04, ContextLimit: 272000},
	"gpt-5.3-codex":                 {Name: "GPT-5.3 Codex", Input: 1.75, Output: 14.0, CacheRead: 0.175, ContextLimit: 272000},
	"gpt-5.3":                       {Name: "GPT-5.3", Input: 1.75, Output: 14.0, CacheRead: 0.175, ContextLimit: 272000},
	"gpt-5.2-codex":                 {Name: "GPT-5.2 Codex", Input: 1.75, Output: 14.0, CacheRead: 0.175, ContextLimit: 272000},
	"gpt-5.2":                       {Name: "GPT-5.2", Input: 1.75, Output: 14.0, CacheRead: 0.175, ContextLimit: 272000},
	"gpt-5.1-codex":                 {Name: "GPT-5.1 Codex", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-5.1-codex-mini":            {Name: "GPT-5.1 Codex Mini", Input: 0.25, Output: 2.0, CacheRead: 0.025, ContextLimit: 272000},
	"gpt-5.1":                       {Name: "GPT-5.1", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-5-codex":                   {Name: "GPT-5 Codex", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-5":                         {Name: "GPT-5", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-5-mini":                    {Name: "GPT-5 Mini", Input: 0.25, Output: 2.0, CacheRead: 0.025, ContextLimit: 272000},
	"gpt-6.3-astra":                 {Name: "GPT-6.3 Astra", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-6.2-astra":                 {Name: "GPT-6.2 Astra", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-6.2-sol":                   {Name: "GPT-6.2 Sol", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-6.1-terra":                 {Name: "GPT-6.1 Terra", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-6.1-sol":                   {Name: "GPT-6.1 Sol", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-6-astra":                   {Name: "GPT-6 Astra", Input: 2.5, Output: 15.0, CacheRead: 0.25, ContextLimit: 272000},
	"gpt-6-sol":                     {Name: "GPT-6 Sol", Input: 2.0, Output: 14.0, CacheRead: 0.2, ContextLimit: 272000},
	"gpt-6-luna":                    {Name: "GPT-6 Luna", Input: 1.25, Output: 10.0, CacheRead: 0.125, ContextLimit: 272000},
	"gpt-4.1":                       {Name: "GPT-4.1", Input: 2.0, Output: 8.0, CacheRead: 0.5, ContextLimit: 1000000},
	"gpt-4.1-mini":                  {Name: "GPT-4.1 Mini", Input: 0.4, Output: 1.6, CacheRead: 0.1, ContextLimit: 1000000},
	"gpt-4o":                        {Name: "GPT-4o", Input: 2.5, Output: 10.0, CacheRead: 1.25, ContextLimit: 128000},
	"gpt-4o-mini":                   {Name: "GPT-4o Mini", Input: 0.15, Output: 0.6, CacheRead: 0.075, ContextLimit: 128000},
	"o3":                            {Name: "OpenAI o3", Input: 2.0, Output: 8.0, CacheRead: 0.5, ContextLimit: 200000},
	"o4-mini":                       {Name: "OpenAI o4 Mini", Input: 1.1, Output: 4.4, CacheRead: 0.275, ContextLimit: 200000},
	"deepseek-chat":                 {Name: "DeepSeek Chat", Input: 0.27, Output: 1.1, CacheRead: 0.07, ContextLimit: 128000},
	"deepseek-reasoner":             {Name: "DeepSeek Reasoner", Input: 0.55, Output: 2.19, CacheRead: 0.14, ContextLimit: 128000},
	"grok-4":                        {Name: "Grok 4", Input: 3.0, Output: 15.0, CacheRead: 0.75, ContextLimit: 256000},
	"internal-orchestrator":         {Name: "Orchestrator", Input: 0, Output: 0, CacheRead: 0, ContextLimit: 1048576},
}

type resolvedRateEntry struct {
	key  string
	rate ModelRate
}

var (
	customRatesMu     sync.RWMutex
	customRates       map[string]ModelRate
	customRatesPath   string
	customRatesAt     time.Time
	resolvedRateCache map[string]resolvedRateEntry
	resolvedRateMiss  map[string]bool
)

var relevantModelHints = []string{
	"gemini", "claude", "gpt", "o1", "o3", "o4", "codex",
	"deepseek", "grok", "qwen", "mistral", "moonshot", "kimi",
	"hydrogen", "neon", "argon", "carbon", "orchestrator",
	"anthropic", "openai", "google", "vertex", "xai",
}

func isRelevantLiveModel(provider, modelID string) bool {
	lp := strings.ToLower(strings.TrimSpace(provider))
	lm := strings.ToLower(strings.TrimSpace(modelID))
	for _, hint := range relevantModelHints {
		if strings.Contains(lm, hint) || strings.Contains(lp, hint) {
			return true
		}
	}
	return false
}

func loadRatesFile(fp string, out map[string]ModelRate, filterLargeLive bool) {
	raw, err := os.ReadFile(fp)
	if err != nil {
		return
	}
	var wrapped struct {
		Models map[string]ModelRate `json:"models"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && len(wrapped.Models) > 0 {
		shouldFilter := filterLargeLive && len(wrapped.Models) > 200
		for k, v := range wrapped.Models {
			if lk := strings.ToLower(strings.TrimSpace(k)); lk != "" {
				if shouldFilter && !isRelevantLiveModel("", lk) {
					continue
				}
				out[lk] = v
			}
		}
		return
	}
	var flat map[string]ModelRate
	if json.Unmarshal(raw, &flat) == nil {
		shouldFilter := filterLargeLive && len(flat) > 200
		for k, v := range flat {
			if lk := strings.ToLower(strings.TrimSpace(k)); lk != "" {
				if shouldFilter && !isRelevantLiveModel("", lk) {
					continue
				}
				out[lk] = v
			}
		}
	}
}

func loadCustomRates() (string, map[string]ModelRate) {
	cfgDir := paths.ConfigDir()
	fp := filepath.Join(cfgDir, "model_prices.json")
	out := map[string]ModelRate{}
	loadRatesFile(filepath.Join(cfgDir, "model_prices_live.json"), out, true)
	loadRatesFile(fp, out, false)
	return fp, out
}

const defaultLivePricingURL = "https://models.dev/api.json"

var livePricingMu sync.Mutex

// LivePricingSync performs an optional best-effort refresh from models.dev/api.json cached for 24h in ConfigDir.
// Disabled automatically when ANTIGRAVITY_TEST=1 or inside go test binaries.
func LivePricingSync(ctx context.Context) error {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" || flag.Lookup("test.v") != nil {
		return nil
	}
	return syncLivePricingFromURL(ctx, defaultLivePricingURL)
}

func syncLivePricingFromURL(ctx context.Context, rawURL string) error {
	livePath := filepath.Join(paths.ConfigDir(), "model_prices_live.json")
	if st, err := os.Stat(livePath); err == nil && time.Since(st.ModTime()) < 24*time.Hour {
		return nil
	}
	livePricingMu.Lock()
	defer livePricingMu.Unlock()
	if st, err := os.Stat(livePath); err == nil && time.Since(st.ModTime()) < 24*time.Hour {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	cli := netprobe.NewSafeHTTPClient(10 * time.Second)
	resp, err := cli.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("pricing sync HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	var root map[string]struct {
		Models map[string]struct {
			Name string `json:"name"`
			Cost *struct {
				Input     float64 `json:"input"`
				Output    float64 `json:"output"`
				CacheRead float64 `json:"cache_read"`
			} `json:"cost"`
			Limit *struct {
				Context int `json:"context"`
			} `json:"limit"`
		} `json:"models"`
	}
	if err := json.Unmarshal(body, &root); err != nil {
		return err
	}
	parsed := map[string]ModelRate{}
	for provName, prov := range root {
		for mid, m := range prov.Models {
			if m.Cost == nil {
				continue
			}
			lk := strings.ToLower(strings.TrimSpace(mid))
			if lk == "" || !isRelevantLiveModel(provName, lk) {
				continue
			}
			ctxLim := 0
			if m.Limit != nil {
				ctxLim = m.Limit.Context
			}
			parsed[lk] = ModelRate{
				Name:         strings.TrimSpace(m.Name),
				Input:        m.Cost.Input,
				Output:       m.Cost.Output,
				CacheRead:    m.Cost.CacheRead,
				ContextLimit: ctxLim,
			}
		}
	}
	if len(parsed) == 0 {
		return nil
	}
	outBytes, err := json.MarshalIndent(map[string]any{"models": parsed}, "", "  ")
	if err != nil {
		return err
	}
	if err := safefs.WriteFileAtomic(livePath, append(outBytes, '\n'), 0o600); err != nil {
		return err
	}
	customRatesMu.Lock()
	customRatesAt = time.Time{}
	customRatesMu.Unlock()
	return nil
}

func getCustomRatesCached() map[string]ModelRate {
	fp := filepath.Join(paths.ConfigDir(), "model_prices.json")
	customRatesMu.RLock()
	if customRates != nil && customRatesPath == fp && time.Since(customRatesAt) < 60*time.Second {
		cr := customRates
		customRatesMu.RUnlock()
		return cr
	}
	customRatesMu.RUnlock()

	loadedPath, loaded := loadCustomRates()
	customRatesMu.Lock()
	customRates = loaded
	customRatesPath = loadedPath
	customRatesAt = time.Now()
	resolvedRateCache = map[string]resolvedRateEntry{}
	resolvedRateMiss = map[string]bool{}
	customRatesMu.Unlock()
	return loaded
}

func isBoundaryMatch(candidate, prefix string) bool {
	if candidate == prefix {
		return true
	}
	if !strings.HasPrefix(candidate, prefix) {
		return false
	}
	next := candidate[len(prefix)]
	return next == '-' || next == '_' || next == '.' || next == ':' || next == '/'
}

// ResolveRate resolves model pricing using longest boundary-safe match (preventing gpt-5.1 -> gpt-5-mini collisions).
func ResolveRate(modelID string) (ModelRate, bool) {
	_, rate, ok := resolveRateWithKey(modelID)
	return rate, ok
}

func resolveRateWithKey(modelID string) (string, ModelRate, bool) {
	norm := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(modelID, "models/")))
	if slug := lookupCatalogPlaceholderSlug(norm); slug != "" {
		norm = slug
	} else if mapped, ok := PlaceholderNames[norm]; ok {
		norm = mapped
	}
	if strings.HasSuffix(norm, ":free") {
		return norm, ModelRate{Name: norm, Input: 0, Output: 0, CacheRead: 0, ContextLimit: 128000}, true
	}
	cr := getCustomRatesCached()
	customRatesMu.RLock()
	if e, ok := resolvedRateCache[norm]; ok {
		customRatesMu.RUnlock()
		return e.key, e.rate, true
	}
	if resolvedRateMiss[norm] {
		customRatesMu.RUnlock()
		return "", ModelRate{}, false
	}
	customRatesMu.RUnlock()

	bestLen := 0
	var bestKey string
	var best ModelRate
	found := false
	checkMap := func(m map[string]ModelRate, allowEqual bool) {
		for lk, v := range m {
			if isBoundaryMatch(norm, lk) && (len(lk) > bestLen || (allowEqual && len(lk) == bestLen)) {
				bestLen = len(lk)
				bestKey = lk
				best = v
				found = true
			}
		}
	}
	checkMap(defaultRates, false)
	if len(cr) > 0 {
		checkMap(cr, true)
	}
	if !found {
		if fb, okFB := ResolveFallbackRate(norm); okFB {
			return norm, fb, true
		}
	}
	customRatesMu.Lock()
	if found {
		if resolvedRateCache != nil {
			resolvedRateCache[norm] = resolvedRateEntry{key: bestKey, rate: best}
		}
	} else if resolvedRateMiss != nil {
		resolvedRateMiss[norm] = true
	}
	customRatesMu.Unlock()
	return bestKey, best, found
}

// ComputeCostUSD calculates total USD cost for uncached input, cache read, and output tokens.
func ComputeCostUSD(modelID string, promptTok, cacheReadTok, outputTok int) float64 {
	rate, ok := ResolveRate(modelID)
	if !ok {
		return 0
	}
	uncached := promptTok - cacheReadTok
	if uncached < 0 {
		uncached = 0
	}
	return (float64(uncached)*rate.Input + float64(cacheReadTok)*rate.CacheRead + float64(outputTok)*rate.Output) / 1_000_000.0
}

// ExportRates returns a merged copy of default and custom pricing tables plus a compact UI map.
func ExportRates() (models map[string]ModelRate, compact map[string][3]float64) {
	models = make(map[string]ModelRate, len(defaultRates))
	for k, v := range defaultRates {
		models[k] = v
	}
	cr := getCustomRatesCached()
	for k, v := range cr {
		models[k] = v
	}
	compact = make(map[string][3]float64, len(models))
	for k, v := range models {
		compact[k] = [3]float64{v.Input, v.CacheRead, v.Output}
	}
	return models, compact
}

// ResolvePlaceholderModel translates internal host MODEL_PLACEHOLDER_M* and MODEL_GOOGLE_* IDs to readable canonical IDs.
func ResolvePlaceholderModel(raw string) string {
	s := strings.TrimSpace(strings.TrimPrefix(raw, "models/"))
	if s == "" {
		return ""
	}
	low := strings.ToLower(s)
	if slug := lookupCatalogPlaceholderSlug(low); slug != "" {
		return slug
	}
	if mapped, ok := PlaceholderNames[low]; ok {
		return mapped
	}
	// Strip optional reasoning suffix (-low/-medium/-high/-xhigh) when checking custom/codex/gemini placeholders.
	if strings.HasPrefix(low, "model_placeholder_m") {
		if idx := strings.IndexByte(low[19:], '-'); idx > 0 {
			base := low[:19+idx]
			suffix := low[19+idx:]
			if slug := lookupCatalogPlaceholderSlug(base); slug != "" {
				return slug + suffix
			}
			if mapped, ok := PlaceholderNames[base]; ok {
				return mapped + suffix
			}
		}
	}
	return s
}
