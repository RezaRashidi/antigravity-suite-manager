package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

// DiscoverProviderModels fetches live chat-capable model IDs for gemini_api_key or openai_api_key.
func DiscoverProviderModels(ctx context.Context, client *http.Client, provider, baseURL, apiKey string) ([]string, error) {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return nil, fmt.Errorf("missing API key")
	}
	if strings.TrimSpace(baseURL) != "" {
		if err := netprobe.ValidateCustomEndpointURL(ctx, baseURL); err != nil {
			return nil, err
		}
	}
	if client == nil {
		if strings.TrimSpace(baseURL) != "" {
			client = endpointHTTPClient(baseURL, 10*time.Second, false)
		} else {
			client = codexHTTPClientFromConfig(10 * time.Second)
		}
	}
	switch provider {
	case "gemini_api_key":
		orig := strings.TrimRight(strings.TrimSpace(baseURL), "/")
		if orig == "" {
			orig = "https://generativelanguage.googleapis.com"
		}
		u := orig + "/v1beta/models?pageSize=200"
		if strings.HasSuffix(strings.ToLower(orig), "/v1beta") {
			u = orig + "/models?pageSize=200"
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("x-goog-api-key", key)
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("gemini API HTTP %d", resp.StatusCode)
		}
		var doc struct {
			Models []struct {
				Name                       string   `json:"name"`
				SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
			} `json:"models"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, err
		}
		var out []string
		for _, m := range doc.Models {
			slug := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
			if slug == "" || isNonChatGeminiSlug(slug) {
				continue
			}
			supportsGen := len(m.SupportedGenerationMethods) == 0
			for _, meth := range m.SupportedGenerationMethods {
				if meth == "generateContent" {
					supportsGen = true
					break
				}
			}
			if supportsGen {
				out = append(out, slug)
			}
		}
		return out, nil
	case "openai_api_key":
		orig := strings.TrimRight(strings.TrimSpace(baseURL), "/")
		if orig == "" {
			orig = "https://api.openai.com/v1"
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, orig+"/models", nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("openAI API HTTP %d", resp.StatusCode)
		}
		var doc struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, err
		}
		var out []string
		for _, m := range doc.Data {
			if id := strings.TrimSpace(m.ID); id != "" {
				out = append(out, id)
			}
		}
		return out, nil
	}
	return nil, nil
}

func isNonChatGeminiSlug(slug string) bool {
	low := strings.ToLower(slug)
	for _, pat := range []string{"-tts", "-image", "imagen", "embedding", "aqa", "lyria", "nano-banana", "transcribe", "live-translate", "deep-research", "robotics", "computer-use", "decision", "learnlm", "antigravity-preview"} {
		if strings.Contains(low, pat) {
			return true
		}
	}
	return false
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
