package gateway

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func cachedAvailableModelsPath() string {
	return filepath.Join(paths.ConfigDir(), "cached_available_models.json")
}

// saveCachedGoogleCatalog persists the most recent Google fetchAvailableModels response for offline/non-Google merges.
func saveCachedGoogleCatalog(raw []byte) {
	if len(raw) < 16 {
		return
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc["models"] == nil {
		return
	}
	_ = safefs.WriteFileAtomic(cachedAvailableModelsPath(), raw, 0o600)
}

func loadCachedGoogleCatalog() []byte {
	raw, err := os.ReadFile(cachedAvailableModelsPath())
	if err != nil || len(raw) < 16 {
		return []byte(`{"models":{}}`)
	}
	return raw
}
