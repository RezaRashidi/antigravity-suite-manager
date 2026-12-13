package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

func classifyHTTPStatus(status int, body []byte) ErrorDecision {
	msg := redact.Text(strings.TrimSpace(string(body)))
	if len(msg) > 400 {
		msg = msg[:400]
	}
	d := ErrorDecision{StatusCode: status, Message: msg}
	switch {
	case status == 401 || status == 403:
		d.Retryable = true
		d.AuthExpired = true
		d.Cooldown = 2 * time.Minute
	case status == 429:
		d.Retryable = true
		d.QuotaExhausted = true
		d.Cooldown = 60 * time.Second
	case status >= 500 || status == 408:
		d.Retryable = true
		d.Cooldown = 15 * time.Second
	default:
		d.Retryable = false
	}
	return d
}

// OpenAIAdapter handles OpenAI Chat Completions, Responses API, and custom OpenAI-compatible endpoints.
type OpenAIAdapter struct {
	Client HTTPDoer
	Name   string // "openai" | "codex" | "custom_endpoint"
}

func (a *OpenAIAdapter) ID() string {
	if a.Name != "" {
		return a.Name
	}
	return "openai"
}

func (a *OpenAIAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

func (a *OpenAIAdapter) FetchCatalog(ctx context.Context, acct AccountRef) ([]ModelSpec, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://api.openai.com/v1"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return nil, err
	}
	if acct.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+acct.APIKey)
	}
	resp, err := a.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("catalog HTTP %d: %s", resp.StatusCode, redact.Text(string(raw)))
	}
	var payload struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	out := make([]ModelSpec, 0, len(payload.Data))
	for _, m := range payload.Data {
		if m.ID != "" {
			out = append(out, ModelSpec{ID: m.ID, Provider: a.ID(), SupportsTools: true})
		}
	}
	return out, nil
}

func (a *OpenAIAdapter) StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://api.openai.com/v1"
	}
	useResponses := strings.EqualFold(acct.APIType, "responses") || strings.EqualFold(acct.APIType, "codex") || a.ID() == "codex"
	endpoint := base + "/chat/completions"
	if useResponses {
		endpoint = base + "/responses"
	}
	bodyMap := buildOpenAIPayload(acct, req, useResponses)
	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return UsageStats{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return UsageStats{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")
	key := acct.APIKey
	if key == "" {
		key = acct.AccessToken
	}
	if key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}
	for k, v := range acct.CustomHeaders {
		if !strings.EqualFold(k, "Host") {
			httpReq.Header.Set(k, v)
		}
	}

	resp, err := a.Client.Do(httpReq)
	if err != nil {
		return UsageStats{}, err
	}
	decBody, dErr := OpenDecodedBody(resp)
	if dErr != nil {
		return UsageStats{}, dErr
	}
	defer decBody.Close()
	if resp.StatusCode >= 400 {
		errRaw, _ := io.ReadAll(io.LimitReader(decBody, 64*1024))
		return UsageStats{}, &UpstreamHTTPError{Decision: a.ClassifyError(resp.StatusCode, errRaw)}
	}

	var usage UsageStats
	var emittedReason bool
	err = StreamSSEEvents(ctx, decBody, func(evName, data string) error {
		if data == "[DONE]" {
			return nil
		}
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) != nil {
			return nil
		}
		chunk := translateOpenAIChunk(evName, obj, &usage)
		if chunk.FinishReason != "" {
			emittedReason = true
		}
		if chunk.Text != "" || chunk.Thinking != "" || len(chunk.ToolCalls) > 0 || chunk.FinishReason != "" || chunk.Usage != nil {
			return emit(chunk)
		}
		return nil
	})
	if err == nil && !emittedReason {
		_ = emit(StreamChunk{FinishReason: "STOP"})
	}
	return usage, err
}

func buildOpenAIPayload(acct AccountRef, req GenerateRequest, useResponses bool) map[string]any {
	eff := strings.TrimSpace(req.ReasoningEffort)
	if eff == "" {
		eff = strings.TrimSpace(acct.ReasoningEffort)
	}
	if useResponses {
		input := make([]map[string]any, 0, len(req.Messages))
		for _, m := range req.Messages {
			content := make([]map[string]any, 0, len(m.Parts))
			for _, p := range m.Parts {
				if p.Type == "image_url" && p.URL != "" {
					content = append(content, map[string]any{"type": "input_image", "image_url": p.URL})
				} else if p.Text != "" {
					content = append(content, map[string]any{"type": "input_text", "text": p.Text})
				}
			}
			input = append(input, map[string]any{"role": m.Role, "content": content})
		}
		p := map[string]any{
			"model":            req.Model,
			"input":            input,
			"stream":           true,
			"prompt_cache_key": PromptCacheKey(req.CascadeID, acct.Provider, req.Model),
		}
		if req.MaxOutputTokens > 0 {
			p["max_output_tokens"] = req.MaxOutputTokens
		}
		if eff != "" && eff != "none" {
			p["reasoning"] = map[string]any{"effort": eff}
		}
		return p
	}
	msgs := make([]map[string]any, 0, len(req.Messages)+1)
	if req.SystemPrompt != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.SystemPrompt})
	}
	for _, m := range req.Messages {
		var txt strings.Builder
		var parts []map[string]any
		hasImg := false
		for _, p := range m.Parts {
			if p.Type == "image_url" && p.URL != "" {
				hasImg = true
				parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": p.URL}})
			} else if p.Text != "" {
				txt.WriteString(p.Text)
				parts = append(parts, map[string]any{"type": "text", "text": p.Text})
			}
		}
		if hasImg {
			msgs = append(msgs, map[string]any{"role": m.Role, "content": parts})
		} else {
			msgs = append(msgs, map[string]any{"role": m.Role, "content": txt.String()})
		}
	}
	out := map[string]any{"model": req.Model, "messages": msgs, "stream": true}
	if req.MaxOutputTokens > 0 {
		out["max_completion_tokens"] = req.MaxOutputTokens
	}
	if req.Temperature != nil {
		out["temperature"] = *req.Temperature
	}
	return out
}

func translateOpenAIChunk(evName string, obj map[string]any, usage *UsageStats) StreamChunk {
	var out StreamChunk
	// Responses API events
	tStr, _ := obj["type"].(string)
	if tStr == "" {
		tStr = evName
	}
	switch tStr {
	case "response.output_text.delta":
		out.Text, _ = obj["delta"].(string)
		return out
	case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
		out.Thinking, _ = obj["delta"].(string)
		return out
	case "response.completed":
		if respObj, ok := obj["response"].(map[string]any); ok {
			if u, ok := respObj["usage"].(map[string]any); ok {
				usage.InputTokens = intFromMap(u, "input_tokens")
				usage.OutputTokens = intFromMap(u, "output_tokens")
				out.Usage = &UsageStats{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
			}
		}
		out.FinishReason = "STOP"
		return out
	}
	// Chat Completions choices
	if choices, ok := obj["choices"].([]any); ok && len(choices) > 0 {
		if c0, ok := choices[0].(map[string]any); ok {
			if delta, ok := c0["delta"].(map[string]any); ok {
				out.Text, _ = delta["content"].(string)
				if rc, ok := delta["reasoning_content"].(string); ok && rc != "" {
					out.Thinking = rc
				}
			}
			if fr, ok := c0["finish_reason"].(string); ok && fr != "" {
				out.FinishReason = strings.ToUpper(fr)
			}
		}
	}
	if u, ok := obj["usage"].(map[string]any); ok {
		usage.InputTokens = intFromMap(u, "prompt_tokens")
		usage.OutputTokens = intFromMap(u, "completion_tokens")
		out.Usage = &UsageStats{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
	}
	return out
}

// GeminiBYOKAdapter talks natively to Google Generative Language API using x-goog-api-key (no Bearer header).
type GeminiBYOKAdapter struct {
	Client HTTPDoer
}

func (a *GeminiBYOKAdapter) ID() string { return "gemini_api_key" }

func (a *GeminiBYOKAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

func (a *GeminiBYOKAdapter) FetchCatalog(ctx context.Context, acct AccountRef) ([]ModelSpec, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", acct.APIKey)
	resp, err := a.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("gemini catalog HTTP %d: %s", resp.StatusCode, redact.Text(string(raw)))
	}
	var payload struct {
		Models []struct {
			Name             string `json:"name"`
			DisplayName      string `json:"displayName"`
			InputTokenLimit  int    `json:"inputTokenLimit"`
			OutputTokenLimit int    `json:"outputTokenLimit"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	out := make([]ModelSpec, 0, len(payload.Models))
	for _, m := range payload.Models {
		id := strings.TrimPrefix(m.Name, "models/")
		if id != "" {
			out = append(out, ModelSpec{
				ID:            id,
				DisplayName:   m.DisplayName,
				Provider:      a.ID(),
				ContextWindow: m.InputTokenLimit,
				MaxOutput:     m.OutputTokenLimit,
				SupportsTools: true,
			})
		}
	}
	return out, nil
}

func (a *GeminiBYOKAdapter) StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	u := fmt.Sprintf("%s/models/%s:streamGenerateContent?alt=sse", base, req.Model)
	contents := make([]map[string]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		role := "user"
		if m.Role == "assistant" || m.Role == "model" {
			role = "model"
		}
		parts := make([]map[string]any, 0, len(m.Parts))
		for _, p := range m.Parts {
			if p.Text != "" {
				parts = append(parts, map[string]any{"text": p.Text})
			}
		}
		contents = append(contents, map[string]any{"role": role, "parts": parts})
	}
	rawBody, _ := json.Marshal(map[string]any{"contents": contents})
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(rawBody))
	if err != nil {
		return UsageStats{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-goog-api-key", acct.APIKey)

	resp, err := a.Client.Do(httpReq)
	if err != nil {
		return UsageStats{}, err
	}
	decBody, dErr := OpenDecodedBody(resp)
	if dErr != nil {
		return UsageStats{}, dErr
	}
	defer decBody.Close()
	if resp.StatusCode >= 400 {
		errRaw, _ := io.ReadAll(io.LimitReader(decBody, 64*1024))
		return UsageStats{}, &UpstreamHTTPError{Decision: a.ClassifyError(resp.StatusCode, errRaw)}
	}
	var usage UsageStats
	var emittedReason bool
	err = StreamSSEEvents(ctx, decBody, func(_, data string) error {
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) != nil {
			return nil
		}
		var chunk StreamChunk
		if um, ok := obj["usageMetadata"].(map[string]any); ok {
			usage.InputTokens = intFromMap(um, "promptTokenCount")
			usage.OutputTokens = intFromMap(um, "candidatesTokenCount")
			chunk.Usage = &UsageStats{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
		}
		if cands, ok := obj["candidates"].([]any); ok && len(cands) > 0 {
			if c0, ok := cands[0].(map[string]any); ok {
				if content, ok := c0["content"].(map[string]any); ok {
					if parts, ok := content["parts"].([]any); ok {
						for _, rp := range parts {
							pm, _ := rp.(map[string]any)
							txt, _ := pm["text"].(string)
							if thought, _ := pm["thought"].(bool); thought {
								chunk.Thinking += txt
							} else {
								chunk.Text += txt
							}
						}
					}
				}
				if fr, ok := c0["finishReason"].(string); ok && fr != "" {
					chunk.FinishReason = fr
					emittedReason = true
				}
			}
		}
		if chunk.Text != "" || chunk.Thinking != "" || chunk.FinishReason != "" || chunk.Usage != nil {
			return emit(chunk)
		}
		return nil
	})
	if err == nil && !emittedReason {
		_ = emit(StreamChunk{FinishReason: "STOP"})
	}
	return usage, err
}

func intFromMap(m map[string]any, key string) int {
	if v, ok := m[key].(float64); ok {
		return int(v)
	}
	return 0
}
