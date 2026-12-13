package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

// AnthropicAdapter implements Anthropic /v1/messages SSE streaming with thinking and clean message_stop finishReason.
type AnthropicAdapter struct {
	Client HTTPDoer
}

func (a *AnthropicAdapter) ID() string { return "anthropic" }

func (a *AnthropicAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

func (a *AnthropicAdapter) FetchCatalog(_ context.Context, acct AccountRef) ([]ModelSpec, error) {
	return []ModelSpec{
		{ID: "claude-opus-4-1", Provider: a.ID(), SupportsTools: true, Reasoning: true},
		{ID: "claude-sonnet-4-5", Provider: a.ID(), SupportsTools: true, Reasoning: true},
	}, nil
}

func (a *AnthropicAdapter) StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://api.anthropic.com/v1"
	}
	msgs := make([]map[string]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		role := "user"
		if m.Role == "assistant" || m.Role == "model" {
			role = "assistant"
		}
		blocks := make([]map[string]any, 0, len(m.Parts))
		for _, p := range m.Parts {
			if p.Text != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": p.Text})
			}
		}
		msgs = append(msgs, map[string]any{"role": role, "content": blocks})
	}
	maxTok := req.MaxOutputTokens
	if maxTok <= 0 {
		maxTok = 8192
	}
	payload := map[string]any{
		"model":      req.Model,
		"messages":   msgs,
		"max_tokens": maxTok,
		"stream":     true,
	}
	if req.SystemPrompt != "" {
		payload["system"] = req.SystemPrompt
	}
	rawBody, _ := json.Marshal(payload)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/messages", bytes.NewReader(rawBody))
	if err != nil {
		return UsageStats{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("anthropic-version", "2023-06-01")
	if acct.APIKey != "" {
		httpReq.Header.Set("x-api-key", acct.APIKey)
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
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) != nil {
			return nil
		}
		evType, _ := obj["type"].(string)
		if evType == "" {
			evType = evName
		}
		var chunk StreamChunk
		switch evType {
		case "message_start":
			if msgObj, ok := obj["message"].(map[string]any); ok {
				if u, ok := msgObj["usage"].(map[string]any); ok {
					usage.InputTokens = intFromMap(u, "input_tokens")
				}
			}
			return nil
		case "content_block_delta":
			if d, ok := obj["delta"].(map[string]any); ok {
				dt, _ := d["type"].(string)
				if dt == "thinking_delta" {
					chunk.Thinking, _ = d["thinking"].(string)
				} else if dt == "text_delta" {
					chunk.Text, _ = d["text"].(string)
				}
			}
		case "message_delta":
			if u, ok := obj["usage"].(map[string]any); ok {
				usage.OutputTokens = intFromMap(u, "output_tokens")
				chunk.Usage = &UsageStats{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens}
			}
			if d, ok := obj["delta"].(map[string]any); ok {
				if sr, ok := d["stop_reason"].(string); ok && sr != "" {
					chunk.FinishReason = mapAnthropicStopReason(sr)
					emittedReason = true
				}
			}
		case "message_stop":
			if !emittedReason {
				chunk.FinishReason = "STOP"
				emittedReason = true
			}
		case "error":
			msg := redact.Text(fmt.Sprintf("%v", obj["error"]))
			return &UpstreamHTTPError{Decision: ErrorDecision{StatusCode: 502, Retryable: true, Message: msg}}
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

func mapAnthropicStopReason(sr string) string {
	switch strings.ToLower(strings.TrimSpace(sr)) {
	case "max_tokens":
		return "MAX_TOKENS"
	case "tool_use":
		return "TOOL_CALLS"
	default:
		return "STOP"
	}
}
