package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// SaveCustomEndpoint persists a URL-discovered Custom Endpoint as an account and syncs custom_models.json.
func SaveCustomEndpoint(_ context.Context, in CustomEndpointInput) (Account, error) {
	if strings.TrimSpace(in.APIURL) == "" {
		return Account{}, fmt.Errorf("endpoint URL is required")
	}
	if len(in.DiscoveredModels) == 0 {
		return Account{}, fmt.Errorf("load models from URL before saving")
	}
	if raw, online, postErr := postRouterJSON("/api/turbo/custom-models/endpoint", map[string]any{
		"id":                in.ID,
		"label":             in.Label,
		"provider":          in.Provider,
		"apiFormat":         in.APIFormat,
		"apiUrl":            in.APIURL,
		"apiKey":            in.APIKey,
		"allowUnauthorized": in.AllowUnauthorized,
		"activate":          in.Activate,
		"discoveredModels":  in.DiscoveredModels,
	}, 6*time.Second); online {
		var out struct {
			OK       bool    `json:"ok"`
			Error    string  `json:"error"`
			Endpoint Account `json:"endpoint"`
		}
		if json.Unmarshal(raw, &out) == nil {
			if out.OK {
				return out.Endpoint, nil
			}
			if out.Error != "" {
				return Account{}, fmt.Errorf("%s", out.Error)
			}
		}
		if postErr != nil {
			return Account{}, postErr
		}
		return Account{}, fmt.Errorf("router rejected custom endpoint")
	}

	label := strings.TrimSpace(in.Label)
	if label == "" {
		if u, err := url.Parse(in.APIURL); err == nil && u.Host != "" {
			label = u.Host
		} else {
			label = "Custom Endpoint"
		}
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		baseID := "custom-" + sanitizeAccountSlug(label)
		id = baseID
		accDir := AccountsDir()
		for idx := 2; idx < 1000; idx++ {
			if _, statErr := os.Stat(filepath.Join(accDir, sanitizeAccountFilename(id)+".json")); statErr != nil {
				break
			}
			id = fmt.Sprintf("%s-%d", baseID, idx)
		}
	}
	format := strings.ToLower(strings.TrimSpace(in.APIFormat))
	if format == "" {
		format = "openai"
	}
	enabledIDs := make([]string, 0, len(in.DiscoveredModels))
	for _, m := range in.DiscoveredModels {
		if m.Enabled {
			enabledIDs = append(enabledIDs, m.ID)
		}
	}
	apiKey := strings.TrimSpace(in.APIKey)
	clearKey := strings.EqualFold(apiKey, "none")
	if apiKey == "" && in.ID != "" {
		apiKey = readRawAccountAPIKey(id)
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	doc := map[string]any{}
	if in.ID != "" {
		if raw, err := os.ReadFile(fp); err == nil {
			_ = json.Unmarshal(raw, &doc)
		}
	}
	if doc == nil {
		doc = map[string]any{}
	}
	doc["email"] = id
	doc["provider"] = "custom_endpoint"
	doc["provider_preset"] = strings.TrimSpace(in.Provider)
	doc["label"] = label
	doc["name"] = label
	doc["auth_method"] = "custom_endpoint"
	doc["tier"] = "Custom Endpoint"
	doc["tier_type"] = "Custom"
	doc["plan"] = "Custom Models Endpoint"
	doc["base_url"] = strings.TrimSpace(in.APIURL)
	doc["api_url"] = strings.TrimSpace(in.APIURL)
	doc["api_format"] = format
	doc["allow_unauthorized"] = in.AllowUnauthorized
	doc["paid_metered"] = true
	doc["discovered_models"] = in.DiscoveredModels
	doc["available_models"] = enabledIDs
	doc["model_count"] = len(enabledIDs)
	doc["updated_at"] = time.Now().UTC().Format(time.RFC3339)
	if clearKey {
		delete(doc, "api_key")
		delete(doc, "key_suffix")
	} else if apiKey != "" {
		doc["api_key"] = apiKey
		if len(apiKey) > 4 {
			doc["key_suffix"] = apiKey[len(apiKey)-4:]
		} else {
			doc["key_suffix"] = apiKey
		}
	}
	if err := writeJSONFileAtomic(fp, doc); err != nil {
		return Account{}, err
	}
	_ = syncCustomModelsJSONFromDiskAccounts()
	if in.Activate {
		_ = SetActiveTarget(id, "both")
	}
	return Account{
		Email:             id,
		DisplayEmail:      label,
		Provider:          "custom_endpoint",
		ProviderPreset:    strings.TrimSpace(in.Provider),
		APIFormat:         format,
		APIURL:            strings.TrimSpace(in.APIURL),
		AllowUnauthorized: in.AllowUnauthorized,
		Label:             label,
		Name:              label,
		Tier:              "Custom Endpoint",
		TierType:          "Custom",
		DiscoveredModels:  in.DiscoveredModels,
		AvailableModels:   enabledIDs,
		ModelCount:        len(enabledIDs),
	}, nil
}

// ToggleCustomEndpointModel toggles one model inside a saved custom_endpoint account and syncs custom_models.json.
func ToggleCustomEndpointModel(id, modelID string, enabled bool) error {
	if raw, online, postErr := postRouterJSON("/api/turbo/custom-models/endpoint/models", map[string]any{
		"id":            id,
		"toggleModelId": modelID,
		"enabled":       enabled,
	}, 4*time.Second); online {
		var out struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &out) == nil {
			if out.OK {
				return nil
			}
			if out.Error != "" {
				return fmt.Errorf("%s", out.Error)
			}
		}
		if postErr != nil {
			return postErr
		}
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	raw, err := os.ReadFile(fp)
	if err != nil {
		return err
	}
	var acc Account
	if err := json.Unmarshal(raw, &acc); err != nil {
		return err
	}
	for i := range acc.DiscoveredModels {
		if strings.EqualFold(acc.DiscoveredModels[i].ID, modelID) {
			acc.DiscoveredModels[i].Enabled = enabled
		}
	}
	return saveEndpointFromDiskDoc(fp, acc)
}

// SaveCustomEndpointModels updates the full discovered/enabled model list for a saved custom_endpoint account.
func SaveCustomEndpointModels(id string, models []DiscoveredModel) error {
	if raw, online, postErr := postRouterJSON("/api/turbo/custom-models/endpoint/models", map[string]any{
		"id":               id,
		"discoveredModels": models,
	}, 4*time.Second); online {
		var out struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &out) == nil {
			if out.OK {
				return nil
			}
			if out.Error != "" {
				return fmt.Errorf("%s", out.Error)
			}
		}
		if postErr != nil {
			return postErr
		}
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	raw, err := os.ReadFile(fp)
	if err != nil {
		return err
	}
	var acc Account
	if err := json.Unmarshal(raw, &acc); err != nil {
		return err
	}
	acc.DiscoveredModels = models
	return saveEndpointFromDiskDoc(fp, acc)
}

func saveEndpointFromDiskDoc(fp string, acc Account) error {
	raw, err := os.ReadFile(fp)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	enabledIDs := make([]string, 0, len(acc.DiscoveredModels))
	for _, m := range acc.DiscoveredModels {
		if m.Enabled {
			enabledIDs = append(enabledIDs, m.ID)
		}
	}
	doc["discovered_models"] = acc.DiscoveredModels
	doc["available_models"] = enabledIDs
	doc["model_count"] = len(enabledIDs)
	doc["updated_at"] = time.Now().UTC().Format(time.RFC3339)
	if err := writeJSONFileAtomic(fp, doc); err != nil {
		return err
	}
	return syncCustomModelsJSONFromDiskAccounts()
}

// DeleteCustomEndpoint removes a saved Custom Endpoint account and cleans custom_models.json.
func DeleteCustomEndpoint(id string) error {
	if raw, online, postErr := postRouterJSON("/api/turbo/custom-models/endpoint/delete", map[string]any{"id": id}, 4*time.Second); online {
		var out struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &out) == nil {
			if out.OK {
				return nil
			}
			if out.Error != "" {
				return fmt.Errorf("%s", out.Error)
			}
		}
		if postErr != nil {
			return postErr
		}
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	_ = os.Remove(fp)
	return syncCustomModelsJSONFromDiskAccounts()
}

func syncCustomModelsJSONFromDiskAccounts() error {
	// Strip legacy synced endpoint entries from global custom_models.json so Custom Endpoint
	// accounts remain isolated to their own active account and never leak into global model lists.
	cmPath := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "custom_models.json")
	raw, err := os.ReadFile(cmPath)
	if err != nil {
		return nil
	}
	var rootMap map[string]any
	if json.Unmarshal(raw, &rootMap) != nil || rootMap == nil {
		return nil
	}
	rawModels, _ := rootMap["models"].([]any)
	manual := make([]any, 0, len(rawModels))
	changed := false
	for _, entry := range rawModels {
		m, ok := entry.(map[string]any)
		if !ok {
			manual = append(manual, entry)
			continue
		}
		if m["endpointId"] != nil || m["provider"] == "custom-endpoint-sync" {
			changed = true
			continue
		}
		manual = append(manual, m)
	}
	if !changed {
		return nil
	}
	rootMap["models"] = manual
	return writeJSONFileAtomic(cmPath, rootMap)
}
