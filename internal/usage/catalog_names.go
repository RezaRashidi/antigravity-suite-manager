package usage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type catalogNameCache struct {
	mu           sync.Mutex
	path         string
	mtime        int64
	size         int64
	byKeyDisplay map[string]string
	byPhSlug     map[string]string
}

var cachedCatalogNames catalogNameCache

func catalogCacheCandidatePath() string {
	p1 := filepath.Join(paths.ConfigDir(), "cached_available_models.json")
	if _, err := os.Stat(p1); err == nil {
		return p1
	}
	p2 := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "cached_available_models.json")
	if _, err := os.Stat(p2); err == nil {
		return p2
	}
	return p1
}

func loadCatalogNameMaps() (byKeyDisplay, byPhSlug map[string]string) {
	fp := catalogCacheCandidatePath()
	fi, err := os.Stat(fp)
	if err != nil {
		return nil, nil
	}
	mtime := fi.ModTime().UnixNano()
	size := fi.Size()

	cachedCatalogNames.mu.Lock()
	if cachedCatalogNames.path == fp && cachedCatalogNames.mtime == mtime && cachedCatalogNames.size == size && cachedCatalogNames.byKeyDisplay != nil {
		d, p := cachedCatalogNames.byKeyDisplay, cachedCatalogNames.byPhSlug
		cachedCatalogNames.mu.Unlock()
		return d, p
	}
	cachedCatalogNames.mu.Unlock()

	raw, err := os.ReadFile(fp)
	if err != nil {
		return nil, nil
	}
	var doc struct {
		Models map[string]struct {
			DisplayName string `json:"displayName"`
			Model       string `json:"model"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &doc) != nil || len(doc.Models) == 0 {
		return nil, nil
	}
	dispMap := make(map[string]string, len(doc.Models)*2)
	phMap := make(map[string]string, len(doc.Models))
	for k, v := range doc.Models {
		lk := strings.ToLower(strings.TrimSpace(k))
		dn := strings.TrimSpace(v.DisplayName)
		ph := strings.ToLower(strings.TrimSpace(v.Model))
		if lk != "" && dn != "" {
			dispMap[lk] = dn
		}
		if ph != "" && (strings.HasPrefix(ph, "model_placeholder_m") || strings.HasPrefix(ph, "model_google_")) {
			if lk != "" && lk != ph {
				phMap[ph] = lk
			}
			if dn != "" {
				dispMap[ph] = dn
			}
		}
	}

	cachedCatalogNames.mu.Lock()
	cachedCatalogNames.path = fp
	cachedCatalogNames.mtime = mtime
	cachedCatalogNames.size = size
	cachedCatalogNames.byKeyDisplay = dispMap
	cachedCatalogNames.byPhSlug = phMap
	cachedCatalogNames.mu.Unlock()
	return dispMap, phMap
}

func lookupCatalogPlaceholderSlug(low string) string {
	_, phMap := loadCatalogNameMaps()
	if phMap == nil {
		return ""
	}
	return phMap[low]
}

func lookupCatalogDisplayName(keys ...string) string {
	dispMap, _ := loadCatalogNameMaps()
	if dispMap == nil {
		return ""
	}
	for _, k := range keys {
		lk := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(k, "models/")))
		if lk == "" {
			continue
		}
		if dn := dispMap[lk]; dn != "" {
			return dn
		}
	}
	return ""
}

func isDisplaySuffixOnly(cand, matchedKey string) bool {
	if cand == matchedKey {
		return true
	}
	if !strings.HasPrefix(cand, matchedKey) {
		return false
	}
	rem := cand[len(matchedKey):]
	switch rem {
	case "-xhigh", "-high", "-medium", "-low", "-minimal", "-preview", "-latest":
		return true
	}
	if len(rem) == 9 && rem[0] == '-' {
		for i := 1; i < 9; i++ {
			if rem[i] < '0' || rem[i] > '9' {
				return false
			}
		}
		return true
	}
	return false
}

func formatDisplayNameWithTier(baseName, lowCand string) string {
	switch {
	case strings.HasSuffix(lowCand, "-xhigh"):
		return baseName + " Extra High"
	case strings.HasSuffix(lowCand, "-high"):
		return baseName + " High"
	case strings.HasSuffix(lowCand, "-medium"):
		return baseName + " Medium"
	case strings.HasSuffix(lowCand, "-low"):
		return baseName + " Low"
	case strings.HasSuffix(lowCand, "-minimal"):
		return baseName + " Minimal"
	default:
		return baseName
	}
}

// DisplayModelName converts raw model IDs into concise UI display labels.
func DisplayModelName(raw string) string {
	resolved := ResolvePlaceholderModel(raw)
	if resolved == "" {
		return "unknown"
	}
	clean := resolved
	if len(clean) > 7 && strings.EqualFold(clean[:7], "custom-") {
		clean = clean[7:]
	}
	// 1. Exact or tier-suffix match in curated defaultRates takes priority.
	for _, cand := range []string{resolved, clean} {
		low := strings.ToLower(strings.TrimSpace(cand))
		bestKey, bestLen := "", 0
		var best ModelRate
		for lk, v := range defaultRates {
			if isBoundaryMatch(low, lk) && len(lk) > bestLen {
				bestLen, bestKey, best = len(lk), lk, v
			}
		}
		if bestLen > 0 && best.Name != "" && isDisplaySuffixOnly(low, bestKey) {
			return formatDisplayNameWithTier(best.Name, low)
		}
	}
	// 2. Live Google catalog displayName (handles newly launched models automatically).
	if dn := lookupCatalogDisplayName(resolved, raw, clean); dn != "" {
		return dn
	}
	// 3. Custom/live pricing displayName ONLY when exact or simple tier/date suffix
	// (never hijack unrelated variants like gemini-pro -> gemini-pro-orchestrator-*).
	for _, cand := range []string{resolved, clean} {
		low := strings.ToLower(strings.TrimSpace(cand))
		if matchedKey, rate, ok := resolveRateWithKey(cand); ok && rate.Name != "" && isDisplaySuffixOnly(low, matchedKey) {
			return formatDisplayNameWithTier(rate.Name, low)
		}
	}
	return clean
}
