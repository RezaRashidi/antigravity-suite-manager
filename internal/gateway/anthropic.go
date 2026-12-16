package gateway

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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

// ID returns the canonical Anthropic adapter identifier.
func (a *AnthropicAdapter) ID() string { return "anthropic" }

// ClassifyError maps an Anthropic HTTP failure into a failover ErrorDecision.
func (a *AnthropicAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

// FetchCatalog queries Anthropic /models when configured or falls back to default Claude models.
func (a *AnthropicAdapter) FetchCatalog(ctx context.Context, acct AccountRef) ([]ModelSpec, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://api.anthropic.com/v1"
	}
	if acct.APIKey != "" {
		if req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil); err == nil {
			req.Header.Set("x-api-key", acct.APIKey)
			req.Header.Set("anthropic-version", "2023-06-01")
			applyCustomHeaders(req, acct.CustomHeaders)
			if resp, rErr := resolveAdapterClient(a.Client, acct.AllowUnauth).Do(req); rErr == nil {
				defer resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
					var doc struct {
						Data []struct {
							ID          string `json:"id"`
							DisplayName string `json:"display_name"`
						} `json:"data"`
					}
					if json.Unmarshal(raw, &doc) == nil && len(doc.Data) > 0 {
						out := make([]ModelSpec, 0, len(doc.Data))
						for _, m := range doc.Data {
							if m.ID != "" {
								out = append(out, ModelSpec{ID: m.ID, DisplayName: m.DisplayName, Provider: a.ID(), SupportsTools: true, Reasoning: true})
							}
						}
						if len(out) > 0 {
							return out, nil
						}
					}
				}
			}
		}
	}
	return []ModelSpec{
		{ID: "claude-opus-4-6", Provider: a.ID(), SupportsTools: true, Reasoning: true},
		{ID: "claude-sonnet-4-6", Provider: a.ID(), SupportsTools: true, Reasoning: true},
		{ID: "claude-haiku-4-5", Provider: a.ID(), SupportsTools: true, Reasoning: true},
	}, nil
}

// StreamGenerate translates a GenerateRequest into Anthropic /v1/messages SSE and emits StreamChunks.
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
			switch p.Type {
			case "thinking":
				if p.Text == "" {
					continue
				}
				sig := ""
				if p.ID != "" {
					sig = globalReasoningCache.Lookup(req.CascadeID, p.ID)
				}
				if sig == "" {
					sig = globalReasoningCache.Lookup(req.CascadeID, anthropicThinkingSigKey(p.Text))
				}
				if sig != "" {
					blocks = append(blocks, map[string]any{"type": "thinking", "thinking": p.Text, "signature": sig})
				} else {
					// Anthropic rejects unsigned thinking blocks with 400; render cross-provider reasoning as text.
					blocks = append(blocks, map[string]any{"type": "text", "text": "<thinking>\n" + p.Text + "\n</thinking>"})
				}
			case "image_url":
				if mime, b64, ok := decodeDataURL(p.URL); ok {
					blocks = append(blocks, map[string]any{
						"type":   "image",
						"source": map[string]any{"type": "base64", "media_type": mime, "data": b64},
					})
				} else if strings.HasPrefix(strings.TrimSpace(p.URL), "https://") {
					blocks = append(blocks, map[string]any{
						"type":   "image",
						"source": map[string]any{"type": "url", "url": strings.TrimSpace(p.URL)},
					})
				}
			case "tool_use":
				var inputObj any = map[string]any{}
				if p.ArgsJSON != "" {
					_ = json.Unmarshal([]byte(p.ArgsJSON), &inputObj)
				}
				cid := p.ID
				if cid == "" {
					cid = "call_" + p.Name
				}
				blocks = append(blocks, map[string]any{"type": "tool_use", "id": cid, "name": p.Name, "input": inputObj})
			case "tool_result":
				cid := p.ID
				if cid == "" {
					cid = "call_" + p.Name
				}
				blocks = append(blocks, map[string]any{"type": "tool_result", "tool_use_id": cid, "content": p.Text})
			default:
				if p.Text != "" {
					blocks = append(blocks, map[string]any{"type": "text", "text": p.Text})
				}
			}
		}
		if len(blocks) > 0 {
			if n := len(msgs); n > 0 && msgs[n-1]["role"] == role {
				if prev, ok := msgs[n-1]["content"].([]map[string]any); ok {
					msgs[n-1]["content"] = append(prev, blocks...)
					continue
				}
			}
			msgs = append(msgs, map[string]any{"role": role, "content": blocks})
		}
	}
	if len(msgs) > 0 {
		if lastBlocks, ok := msgs[len(msgs)-1]["content"].([]map[string]any); ok && len(lastBlocks) > 0 {
			lastBlocks[len(lastBlocks)-1]["cache_control"] = map[string]any{"type": "ephemeral"}
		}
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
	if req.Temperature != nil {
		payload["temperature"] = *req.Temperature
	}
	applyAnthropicThinkingConfig(payload, req, maxTok)
	if req.SystemPrompt != "" {
		payload["system"] = []map[string]any{
			{
				"type":          "text",
				"text":          req.SystemPrompt,
				"cache_control": map[string]any{"type": "ephemeral"},
			},
		}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			schema, _ := CoerceProtobufSchemaTypes(t.Parameters).(map[string]any)
			if schema == nil {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{"name": t.Name, "description": t.Description, "input_schema": schema})
		}
		tools[len(tools)-1]["cache_control"] = map[string]any{"type": "ephemeral"}
		payload["tools"] = tools
	}
	decBody, err := a.postStreamWith400Fallback(ctx, acct, base+"/messages", payload)
	if err != nil {
		return UsageStats{}, err
	}
	defer decBody.Close()

	var usage UsageStats
	var emittedReason bool
	type pendingAnthropicBlock struct {
		part ContentPart
		args strings.Builder
	}
	type pendingAnthropicThinking struct {
		text strings.Builder
		sig  strings.Builder
	}
	pendingBlocks := map[int]*pendingAnthropicBlock{}
	pendingThinking := map[int]*pendingAnthropicThinking{}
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
					usage.CachedInputTokens = intFromMap(u, "cache_read_input_tokens")
					if cr := intFromMap(u, "cache_creation_input_tokens"); cr > 0 {
						usage.InputTokens += cr
					}
				}
			}
			return nil
		case "content_block_start":
			idx := intFromMap(obj, "index")
			if cb, ok := obj["content_block"].(map[string]any); ok {
				switch bt, _ := cb["type"].(string); bt {
				case "tool_use":
					id, _ := cb["id"].(string)
					name, _ := cb["name"].(string)
					pendingBlocks[idx] = &pendingAnthropicBlock{part: ContentPart{Type: "tool_use", ID: id, Name: name}}
				case "thinking":
					pt := &pendingAnthropicThinking{}
					if t, _ := cb["thinking"].(string); t != "" {
						pt.text.WriteString(t)
					}
					if s, _ := cb["signature"].(string); s != "" {
						pt.sig.WriteString(s)
					}
					pendingThinking[idx] = pt
				}
			}
		case "content_block_delta":
			idx := intFromMap(obj, "index")
			if d, ok := obj["delta"].(map[string]any); ok {
				dt, _ := d["type"].(string)
				switch dt {
				case "thinking_delta":
					txt, _ := d["thinking"].(string)
					chunk.Thinking = txt
					if pt := pendingThinking[idx]; pt != nil {
						pt.text.WriteString(txt)
					}
				case "signature_delta":
					if pt := pendingThinking[idx]; pt != nil {
						sigPart, _ := d["signature"].(string)
						pt.sig.WriteString(sigPart)
					}
				case "text_delta":
					chunk.Text, _ = d["text"].(string)
				case "input_json_delta":
					if pb := pendingBlocks[idx]; pb != nil {
						partJSON, _ := d["partial_json"].(string)
						pb.args.WriteString(partJSON)
					}
				}
			}
		case "content_block_stop":
			idx := intFromMap(obj, "index")
			if pb := pendingBlocks[idx]; pb != nil {
				pb.part.ArgsJSON = pb.args.String()
				chunk.ToolCalls = append(chunk.ToolCalls, pb.part)
				delete(pendingBlocks, idx)
			}
			if pt := pendingThinking[idx]; pt != nil {
				if pt.sig.Len() > 0 && pt.text.Len() > 0 {
					globalReasoningCache.Store(req.CascadeID, anthropicThinkingSigKey(pt.text.String()), pt.sig.String())
				}
				delete(pendingThinking, idx)
			}
		case "message_delta":
			if u, ok := obj["usage"].(map[string]any); ok {
				usage.OutputTokens = intFromMap(u, "output_tokens")
				if cr := intFromMap(u, "cache_read_input_tokens"); cr > 0 {
					usage.CachedInputTokens = cr
				}
				chunk.Usage = &UsageStats{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens, CachedInputTokens: usage.CachedInputTokens}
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

func anthropicThinkingSigKey(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "anth_think_" + hex.EncodeToString(sum[:12])
}

func isAnthropicAdaptiveThinkingModel(model string) bool {
	low := strings.ToLower(strings.TrimSpace(model))
	return strings.Contains(low, "4-6") || strings.Contains(low, "4.6") ||
		strings.Contains(low, "-5-") || strings.Contains(low, "-5.") || strings.Contains(low, "claude-5")
}

func mapAnthropicAdaptiveEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "minimal", "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh", "max":
		return "max"
	default:
		return ""
	}
}

func applyAnthropicThinkingConfig(payload map[string]any, req GenerateRequest, maxTok int) {
	if req.RawBody != nil {
		if rawTh, ok := req.RawBody["thinking"].(map[string]any); ok {
			tType := strings.ToLower(strings.TrimSpace(strField(rawTh, "type")))
			switch tType {
			case "disabled":
				return
			case "adaptive":
				payload["thinking"] = map[string]any{"type": "adaptive"}
				if eff := mapAnthropicAdaptiveEffort(req.ReasoningEffort); eff != "" {
					payload["output_config"] = map[string]any{"effort": eff}
				}
				return
			case "enabled":
				budget := 4096
				if bt, okB := rawTh["budget_tokens"].(float64); okB && bt >= 1024 {
					budget = int(bt)
				}
				if maxTok <= budget {
					payload["max_tokens"] = budget + 4096
				}
				payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budget}
				return
			}
		}
	}
	if req.ReasoningEffort == "" || strings.EqualFold(req.ReasoningEffort, "none") {
		return
	}
	if isAnthropicAdaptiveThinkingModel(req.Model) {
		payload["thinking"] = map[string]any{"type": "adaptive"}
		if eff := mapAnthropicAdaptiveEffort(req.ReasoningEffort); eff != "" {
			payload["output_config"] = map[string]any{"effort": eff}
		}
		return
	}
	budget := 4096
	switch strings.ToLower(strings.TrimSpace(req.ReasoningEffort)) {
	case "low", "minimal":
		budget = 1024
	case "high", "xhigh", "max":
		budget = 16384
	}
	if maxTok <= budget {
		payload["max_tokens"] = budget + 4096
	}
	payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budget}
}

func (a *AnthropicAdapter) postStreamWith400Fallback(ctx context.Context, acct AccountRef, endpoint string, payload map[string]any) (io.ReadCloser, error) {
	for attempt := 0; attempt < 3; attempt++ {
		rawBody, _ := json.Marshal(payload)
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Accept", "text/event-stream")
		httpReq.Header.Set("Accept-Encoding", "identity")
		httpReq.Header.Set("anthropic-version", "2023-06-01")
		if acct.APIKey != "" {
			httpReq.Header.Set("x-api-key", acct.APIKey)
		}
		applyCustomHeaders(httpReq, acct.CustomHeaders)
		resp, err := resolveAdapterClient(a.Client, acct.AllowUnauth).Do(httpReq)
		if err != nil {
			return nil, err
		}
		decBody, dErr := OpenDecodedBody(resp)
		if dErr != nil {
			return nil, dErr
		}
		if resp.StatusCode < 400 {
			return decBody, nil
		}
		errRaw, _ := io.ReadAll(io.LimitReader(decBody, 64*1024))
		_ = decBody.Close()
		if resp.StatusCode == http.StatusBadRequest && attempt < 2 {
			low := strings.ToLower(string(errRaw))
			retried := false
			if strings.Contains(low, "temperature") {
				if _, had := payload["temperature"]; had {
					delete(payload, "temperature")
					retried = true
				}
			}
			if strings.Contains(low, "output_config") {
				if _, had := payload["output_config"]; had {
					delete(payload, "output_config")
					retried = true
				}
			}
			if strings.Contains(low, "adaptive") {
				if th, ok := payload["thinking"].(map[string]any); ok && th["type"] == "adaptive" {
					payload["thinking"] = map[string]any{"type": "enabled", "budget_tokens": 4096}
					if mt, _ := payload["max_tokens"].(int); mt <= 4096 {
						payload["max_tokens"] = 8192
					}
					retried = true
				}
			}
			if retried {
				continue
			}
		}
		return nil, &UpstreamHTTPError{Decision: a.ClassifyError(resp.StatusCode, errRaw)}
	}
	return nil, &UpstreamHTTPError{Decision: classifyHTTPStatus(http.StatusBadRequest, []byte("bad request"))}
}
