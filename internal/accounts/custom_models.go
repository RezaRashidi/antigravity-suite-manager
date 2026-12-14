package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/anthropics/anthropic-sdk-go"
	anthopt "github.com/anthropics/anthropic-sdk-go/option"
	"github.com/openai/openai-go"
	oaiopt "github.com/openai/openai-go/option"
	"google.golang.org/genai"
)

// CustomEndpointPreset describes a quick-fill provider preset for Custom Models URL discovery.
type CustomEndpointPreset struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	DefaultURL string `json:"defaultUrl"`
	APIFormat  string `json:"apiFormat"`
}

// CustomEndpointInput configures saving or discovering models from a Custom Endpoint URL.
type CustomEndpointInput struct {
	ID                string            `json:"id,omitempty"`
	Label             string            `json:"label,omitempty"`
	Provider          string            `json:"provider,omitempty"`
	APIFormat         string            `json:"apiFormat,omitempty"`
	APIURL            string            `json:"apiUrl"`
	APIKey            string            `json:"apiKey,omitempty"`
	AllowUnauthorized bool              `json:"allowUnauthorized,omitempty"`
	Activate          bool              `json:"activate,omitempty"`
	ContextWindow     int               `json:"contextWindow,omitempty"`
	CustomHeaders     map[string]string `json:"customHeaders,omitempty"`
	DiscoveredModels  []DiscoveredModel `json:"discoveredModels,omitempty"`
}

var (
	reOpenAIVerPath = regexp.MustCompile(`(?i)/(?:v\d+(?:beta\d*)?)$`)
	reEndpointTail  = regexp.MustCompile(`(?i)/(?:chat/completions|completions|responses|messages|models(?:/.*)?)$`)
)

// DefaultCustomPresets returns standard Custom Model endpoint presets.
func DefaultCustomPresets() []CustomEndpointPreset {
	return []CustomEndpointPreset{
		{ID: "openai", Label: "OpenAI Compatible (/v1)", DefaultURL: "https://api.openai.com/v1/", APIFormat: "openai"},
		{ID: "openai-responses", Label: "OpenAI Responses (/v1/responses)", DefaultURL: "https://api.openai.com/v1/responses", APIFormat: "responses"},
		{ID: "openrouter", Label: "OpenRouter", DefaultURL: "https://openrouter.ai/api/v1/", APIFormat: "openai"},
		{ID: "anthropic", Label: "Anthropic (Claude)", DefaultURL: "https://api.anthropic.com/v1/", APIFormat: "anthropic"},
		{ID: "google", Label: "Google Gemini (v1beta)", DefaultURL: "https://generativelanguage.googleapis.com/v1beta/", APIFormat: "google"},
		{ID: "ollama", Label: "Ollama (Local)", DefaultURL: "http://127.0.0.1:11434/v1/", APIFormat: "openai"},
		{ID: "gateway", Label: "AI Gateway / New-API / LiteLLM", DefaultURL: "http://127.0.0.1:8000/v1/", APIFormat: "openai"},
	}
}

func normalizeDiscoveryBaseURL(rawURL, apiFormat string) (baseRoot, fullModelsURL string, err error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", fmt.Errorf("endpoint URL is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", "", fmt.Errorf("enter a valid http:// or https:// endpoint URL")
	}
	u.Fragment = ""
	u.RawQuery = ""
	p := strings.TrimRight(u.Path, "/")
	p = reEndpointTail.ReplaceAllString(p, "")
	if apiFormat == "google" {
		ver := "v1beta"
		if strings.HasSuffix(p, "/v1") {
			p = strings.TrimSuffix(p, "/v1")
			ver = "v1"
		} else if strings.HasSuffix(p, "/v1beta") {
			p = strings.TrimSuffix(p, "/v1beta")
			ver = "v1beta"
		}
		u.Path = strings.TrimRight(p, "/") + "/"
		root := u.String()
		return root, strings.TrimRight(root, "/") + "/" + ver + "/models", nil
	}
	if apiFormat == "anthropic" {
		p = strings.TrimSuffix(p, "/v1")
		u.Path = strings.TrimRight(p, "/") + "/"
		root := u.String()
		return root, strings.TrimRight(root, "/") + "/v1/models", nil
	}
	if !reOpenAIVerPath.MatchString(p) {
		p += "/v1"
	}
	u.Path = strings.TrimRight(p, "/") + "/"
	sdkBase := u.String()
	return sdkBase, strings.TrimRight(sdkBase, "/") + "/models", nil
}

func redactDisplayURL(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return netprobe.RedactProxyURL(rawURL)
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

func inferModelCapabilities(id string) (thinking, vision bool) {
	low := strings.ToLower(id)
	thinking = strings.Contains(low, "reason") || strings.Contains(low, "think") ||
		strings.Contains(low, "r1") || strings.Contains(low, "gpt-5") ||
		strings.Contains(low, "gpt-6") || strings.Contains(low, "o1") ||
		strings.Contains(low, "o3") || strings.Contains(low, "o4") ||
		strings.Contains(low, "opus") || strings.Contains(low, "sonnet-4")
	vision = !strings.Contains(low, "embed") && !strings.Contains(low, "tts")
	return thinking, vision
}

// DiscoverEndpointModels loads available models from a Custom Model URL using the official
// Go SDKs (openai-go, anthropic-sdk-go, google.golang.org/genai) plus HTTP fallback for custom gateways.
func DiscoverEndpointModels(ctx context.Context, in CustomEndpointInput) ([]DiscoveredModel, error) {
	if err := netprobe.ValidateCustomEndpointURL(ctx, in.APIURL); err != nil {
		return nil, err
	}
	format := strings.ToLower(strings.TrimSpace(in.APIFormat))
	if format == "" {
		format = "openai"
	}
	sdkBase, fullURL, err := normalizeDiscoveryBaseURL(in.APIURL, format)
	if err != nil {
		return nil, err
	}
	apiKey := strings.TrimSpace(in.APIKey)
	if apiKey == "" {
		if in.ID != "" {
			storedKey, storedURL := readAccountKeyAndURL(in.ID)
			if storedKey != "" {
				callerNorm := comparableEndpointURL(in.APIURL)
				storedNorm := comparableEndpointURL(storedURL)
				if callerNorm == "" || storedNorm == "" || callerNorm != storedNorm {
					return nil, fmt.Errorf("stored API key cannot be reused for a different endpoint URL; provide apiKey explicitly")
				}
				apiKey = storedKey
			}
		}
	} else if strings.EqualFold(apiKey, "none") {
		apiKey = ""
	}
	httpCli := endpointHTTPClient(in.APIURL, 15*time.Second, in.AllowUnauthorized)

	var models []DiscoveredModel
	var sdkErr error

	switch format {
	case "anthropic":
		opts := []anthopt.RequestOption{
			anthopt.WithBaseURL(sdkBase),
			anthopt.WithHTTPClient(httpCli),
			anthopt.WithRequestTimeout(15 * time.Second),
		}
		if apiKey != "" && !strings.EqualFold(apiKey, "none") {
			opts = append(opts, anthopt.WithAPIKey(apiKey))
		} else {
			opts = append(opts, anthopt.WithoutEnvironmentDefaults())
		}
		cli := anthropic.NewClient(opts...)
		page, lErr := cli.Models.List(ctx, anthropic.ModelListParams{Limit: anthropic.Int(200)})
		if lErr == nil && page != nil {
			for _, m := range page.Data {
				think, vis := inferModelCapabilities(m.ID)
				if m.Capabilities.Thinking.Supported {
					think = true
				}
				disp := strings.TrimSpace(m.DisplayName)
				if disp == "" {
					disp = m.ID
				}
				models = append(models, DiscoveredModel{
					ID:               m.ID,
					DisplayName:      disp,
					ContextWindow:    int(m.MaxInputTokens),
					MaxOutputTokens:  int(m.MaxTokens),
					SupportsThinking: think,
					SupportsVision:   vis,
					Enabled:          true,
				})
			}
		} else {
			sdkErr = lErr
		}
	case "google":
		ver := "v1beta"
		if strings.Contains(fullURL, "/v1/models") {
			ver = "v1"
		}
		cli, cErr := genai.NewClient(ctx, &genai.ClientConfig{
			APIKey:     apiKey,
			Backend:    genai.BackendGeminiAPI,
			HTTPClient: httpCli,
			HTTPOptions: genai.HTTPOptions{
				BaseURL:    sdkBase,
				APIVersion: ver,
			},
		})
		if cErr != nil {
			sdkErr = cErr
		} else {
			page, lErr := cli.Models.List(ctx, &genai.ListModelsConfig{PageSize: 200})
			if lErr == nil {
				for _, m := range page.Items {
					id := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
					if id == "" || isNonChatGeminiID(id) {
						continue
					}
					disp := strings.TrimSpace(m.DisplayName)
					if disp == "" {
						disp = id
					}
					models = append(models, DiscoveredModel{
						ID:               id,
						DisplayName:      disp,
						ContextWindow:    int(m.InputTokenLimit),
						MaxOutputTokens:  int(m.OutputTokenLimit),
						SupportsThinking: m.Thinking,
						SupportsVision:   true,
						Enabled:          true,
					})
				}
			} else {
				sdkErr = lErr
			}
		}
	default:
		keyForSDK := apiKey
		if keyForSDK == "" {
			keyForSDK = "none"
		}
		cli := openai.NewClient(
			oaiopt.WithAPIKey(keyForSDK),
			oaiopt.WithBaseURL(sdkBase),
			oaiopt.WithHTTPClient(httpCli),
			oaiopt.WithRequestTimeout(15*time.Second),
		)
		page, lErr := cli.Models.List(ctx)
		if lErr == nil && page != nil {
			for _, m := range page.Data {
				id := strings.TrimPrefix(strings.TrimSpace(m.ID), "models/")
				if id == "" {
					continue
				}
				think, vis := inferModelCapabilities(id)
				models = append(models, DiscoveredModel{
					ID:               id,
					DisplayName:      id,
					ContextWindow:    128000,
					SupportsThinking: think,
					SupportsVision:   vis,
					Enabled:          true,
				})
			}
		} else {
			sdkErr = lErr
		}
	}

	if len(models) > 0 {
		return dedupeDiscoveredModels(models), nil
	}

	// Fallback raw JSON probe (handles array responses, custom gateways, or proxies that omit standard pagination envelopes).
	fb, fbErr := discoverModelsRawHTTP(ctx, httpCli, fullURL, format, apiKey)
	if fbErr == nil && len(fb) > 0 {
		return dedupeDiscoveredModels(fb), nil
	}
	if sdkErr != nil {
		return nil, sdkErr
	}
	if fbErr != nil {
		return nil, fbErr
	}
	return nil, fmt.Errorf("endpoint returned 0 models")
}

func isNonChatGeminiID(id string) bool {
	low := strings.ToLower(id)
	for _, tok := range []string{"embedding", "imagen", "veo", "-tts", "-image", "aqa", "lyria", "robotics", "learnlm"} {
		if strings.Contains(low, tok) {
			return true
		}
	}
	return false
}

func dedupeDiscoveredModels(items []DiscoveredModel) []DiscoveredModel {
	seen := map[string]bool{}
	out := make([]DiscoveredModel, 0, len(items))
	for _, it := range items {
		id := strings.TrimPrefix(strings.TrimSpace(it.ID), "models/")
		if id == "" || seen[strings.ToLower(id)] {
			continue
		}
		seen[strings.ToLower(id)] = true
		it.ID = id
		if strings.TrimSpace(it.DisplayName) == "" {
			it.DisplayName = id
		}
		out = append(out, it)
	}
	return out
}

func discoverModelsRawHTTP(ctx context.Context, client *http.Client, targetURL, format, apiKey string) ([]DiscoveredModel, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" && !strings.EqualFold(apiKey, "none") {
		switch format {
		case "anthropic":
			req.Header.Set("x-api-key", apiKey)
			req.Header.Set("anthropic-version", "2023-06-01")
		case "google":
			req.Header.Set("x-goog-api-key", apiKey)
			req.Header.Set("Authorization", "Bearer "+apiKey)
		default:
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, redactDisplayURL(targetURL))
	}
	var root any
	if err := json.Unmarshal(body, &root); err != nil {
		return nil, err
	}
	var rawList []any
	switch v := root.(type) {
	case []any:
		rawList = v
	case map[string]any:
		if arr, ok := v["data"].([]any); ok {
			rawList = arr
		} else if arr, ok := v["models"].([]any); ok {
			rawList = arr
		}
	}
	var out []DiscoveredModel
	for _, entry := range rawList {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, _ := m["id"].(string)
		if id == "" {
			id, _ = m["name"].(string)
		}
		id = strings.TrimPrefix(strings.TrimSpace(id), "models/")
		if id == "" {
			continue
		}
		disp, _ := m["displayName"].(string)
		if disp == "" {
			disp, _ = m["display_name"].(string)
		}
		think, vis := inferModelCapabilities(id)
		out = append(out, DiscoveredModel{ID: id, DisplayName: disp, SupportsThinking: think, SupportsVision: vis, Enabled: true})
	}
	return out, nil
}

func comparableEndpointURL(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if scheme == "" || host == "" {
		return ""
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	hostPort := host
	if strings.Contains(host, ":") {
		hostPort = "[" + host + "]"
	}
	if port != "" {
		hostPort += ":" + port
	}
	p := strings.TrimRight(u.Path, "/")
	return scheme + "://" + hostPort + p
}

func readAccountKeyAndURL(email string) (string, string) {
	fp, err := safeAccountFilePath(email)
	if err != nil {
		return "", ""
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		return "", ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil {
		k, _ := m["api_key"].(string)
		base, _ := m["base_url"].(string)
		if strings.TrimSpace(base) == "" {
			base, _ = m["api_url"].(string)
		}
		return k, strings.TrimSpace(base)
	}
	return "", ""
}

func readRawAccountAPIKey(email string) string {
	k, _ := readAccountKeyAndURL(email)
	return k
}
