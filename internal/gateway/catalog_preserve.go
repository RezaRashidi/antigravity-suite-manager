package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func cachedAvailableModelsPath() string {
	return filepath.Join(paths.ConfigDir(), "cached_available_models.json")
}

func hasHealthyPaidGoogleModels(models map[string]any) bool {
	for k, v := range models {
		m, _ := v.(map[string]any)
		if !strings.HasSuffix(strings.ToLower(k), "-disabled") && (m == nil || m["disabled"] != true) {
			low := strings.ToLower(k)
			if strings.Contains(low, "gemini-4-carbon") || strings.Contains(low, "gemini-4-neon") || strings.Contains(low, "5-5") || strings.Contains(low, "orchestrator") {
				return true
			}
		}
	}
	return false
}

// saveCachedGoogleCatalog persists the Google fetchAvailableModels response for offline/non-Google merges,
// preserving existing Paid Google models when a Free account later returns a smaller catalog.
func saveCachedGoogleCatalog(raw []byte) {
	if len(raw) < 16 {
		return
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	newModels, _ := doc["models"].(map[string]any)
	if len(newModels) == 0 {
		return
	}
	outBytes := raw
	if !hasHealthyPaidGoogleModels(newModels) {
		var prevDoc map[string]any
		if prevRaw, err := os.ReadFile(cachedAvailableModelsPath()); err == nil && json.Unmarshal(prevRaw, &prevDoc) == nil {
			if prevModels, ok := prevDoc["models"].(map[string]any); ok && hasHealthyPaidGoogleModels(prevModels) {
				for k, v := range newModels {
					if !strings.HasSuffix(strings.ToLower(k), "-disabled") {
						prevModels[k] = v
					}
				}
				for k, v := range prevModels {
					m, _ := v.(map[string]any)
					if strings.HasSuffix(strings.ToLower(k), "-disabled") || (m != nil && m["disabled"] == true) {
						delete(prevModels, k)
					}
				}
				prevDoc["models"] = prevModels
				if merged, err := json.Marshal(prevDoc); err == nil {
					outBytes = merged
				}
			}
		}
	}
	_ = safefs.WriteFileAtomic(cachedAvailableModelsPath(), outBytes, 0o600)
}

func loadCachedGoogleCatalog() []byte {
	raw, err := os.ReadFile(cachedAvailableModelsPath())
	if err != nil || len(raw) < 16 {
		return []byte(`{"models":{}}`)
	}
	return raw
}
