package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func resolveAdapterClient(c HTTPDoer, allowUnauth bool) HTTPDoer {
	if allowUnauth {
		if unauthCli, err := egress.NewHTTPClientWithOptions(readActiveProxyClientOptions(true)); err == nil {
			return unauthCli
		}
	}
	if c != nil {
		return c
	}
	if cli, err := egress.NewHTTPClientWithOptions(readActiveProxyClientOptions(false)); err == nil {
		return cli
	}
	return &http.Client{Timeout: 60 * time.Second}
}

func applyCustomHeaders(req *http.Request, headers map[string]string) {
	for k, v := range headers {
		if !strings.EqualFold(k, "Host") {
			req.Header.Set(k, v)
		}
	}
}

func classifyHTTPStatus(status int, body []byte) ErrorDecision {
	redacted := redact.Text(strings.TrimSpace(string(body)))
	msg := usage.FormatHTTPAbortReason(status, []byte(redacted))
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

// ID returns the configured adapter identifier ("openai", "codex", or "custom_endpoint").
func (a *OpenAIAdapter) ID() string {
	if a.Name != "" {
		return a.Name
	}
	return "openai"
}

// ClassifyError maps an upstream HTTP status and response body into a failover ErrorDecision.
func (a *OpenAIAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

// FetchCatalog queries an OpenAI-compatible /models endpoint and returns normalized ModelSpecs.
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
	applyCustomHeaders(req, acct.CustomHeaders)
	resp, err := resolveAdapterClient(a.Client, acct.AllowUnauth).Do(req)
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

// StreamGenerate translates a GenerateRequest to Chat Completions or Responses SSE and emits StreamChunks.
func (a *OpenAIAdapter) StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://api.openai.com/v1"
	}
	useResponses := strings.EqualFold(acct.APIType, "responses") || strings.EqualFold(acct.APIType, "codex") || a.ID() == "codex"
	endpoint := resolveOpenAIEndpoint(base, useResponses)
	bodyMap := buildOpenAIPayload(acct, req, useResponses)
	if a.ID() == "codex" || strings.EqualFold(acct.APIType, "codex") {
		decorateCodexPayload(acct, req, bodyMap)
	}
	resp, decBody, err := a.postStreamWith400Fallback(ctx, acct, endpoint, bodyMap)
	if err != nil {
		return UsageStats{}, err
	}
	_ = resp
	defer decBody.Close()

	var usage UsageStats
	var emittedReason bool
	var outChunks int
	pendingFnCalls := map[string]*pendingToolCall{}
	var dsmlBuf *dsmlStreamBuffer
	if !useResponses {
		dsmlBuf = &dsmlStreamBuffer{}
	}
	err = StreamSSEEvents(ctx, decBody, func(evName, data string) error {
		if data == "[DONE]" {
			var doneChunk StreamChunk
			if dsmlBuf != nil {
				remTxt, remCalls := dsmlBuf.Flush()
				doneChunk.Text = remTxt
				doneChunk.ToolCalls = append(doneChunk.ToolCalls, remCalls...)
			}
			if flushed := flushPendingToolCalls(pendingFnCalls); len(flushed) > 0 {
				doneChunk.ToolCalls = append(doneChunk.ToolCalls, flushed...)
				if !emittedReason {
					doneChunk.FinishReason = "TOOL_CALLS"
					emittedReason = true
				}
			}
			if doneChunk.Text != "" || len(doneChunk.ToolCalls) > 0 || doneChunk.FinishReason != "" {
				outChunks++
				return emit(doneChunk)
			}
			return nil
		}
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) != nil {
			return nil
		}
		if errObj, ok := obj["error"].(map[string]any); ok {
			msg, _ := errObj["message"].(string)
			return &UpstreamHTTPError{Decision: classifyHTTPStatus(502, []byte(msg))}
		}
		chunk := translateOpenAIChunkWithDSML(evName, obj, &usage, pendingFnCalls, dsmlBuf)
		if chunk.FinishReason != "" {
			emittedReason = true
		}
		if chunk.Text != "" || chunk.Thinking != "" || len(chunk.ToolCalls) > 0 {
			outChunks++
		}
		if chunk.Text != "" || chunk.Thinking != "" || len(chunk.ToolCalls) > 0 || chunk.FinishReason != "" || chunk.Usage != nil {
			return emit(chunk)
		}
		return nil
	})
	if err == nil {
		var eofChunk StreamChunk
		if dsmlBuf != nil {
			remTxt, remCalls := dsmlBuf.Flush()
			eofChunk.Text = remTxt
			eofChunk.ToolCalls = append(eofChunk.ToolCalls, remCalls...)
		}
		if flushed := flushPendingToolCalls(pendingFnCalls); len(flushed) > 0 {
			eofChunk.ToolCalls = append(eofChunk.ToolCalls, flushed...)
			if !emittedReason {
				eofChunk.FinishReason = "TOOL_CALLS"
				emittedReason = true
			}
		}
		if eofChunk.Text != "" || len(eofChunk.ToolCalls) > 0 || eofChunk.FinishReason != "" {
			outChunks++
			if !emittedReason {
				emittedReason = true
				eofChunk.FinishReason = "STOP"
			}
			_ = emit(eofChunk)
		}
	}
	if err == nil && !emittedReason && outChunks > 0 {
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
			var content []map[string]any
			flushContent := func() {
				if len(content) > 0 {
					input = append(input, map[string]any{"role": m.Role, "content": content})
					content = nil
				}
			}
			for _, p := range m.Parts {
				switch p.Type {
				case "thinking":
					continue
				case "image_url":
					if p.URL != "" {
						content = append(content, map[string]any{"type": "input_image", "image_url": p.URL})
					}
				case "tool_use":
					flushContent()
					args := p.ArgsJSON
					if args == "" {
						args = "{}"
					}
					cid := p.ID
					if cid == "" {
						cid = "call_" + p.Name
					}
					input = append(input, map[string]any{
						"type":      "function_call",
						"call_id":   cid,
						"name":      p.Name,
						"arguments": args,
					})
				case "tool_result":
					flushContent()
					cid := p.ID
					if cid == "" {
						cid = "call_" + p.Name
					}
					input = append(input, map[string]any{
						"type":    "function_call_output",
						"call_id": cid,
						"output":  p.Text,
					})
				default:
					if p.Text != "" {
						txtType := "input_text"
						if m.Role == "assistant" {
							txtType = "output_text"
						}
						content = append(content, map[string]any{"type": txtType, "text": p.Text})
					}
				}
			}
			flushContent()
		}
		p := map[string]any{
			"model":            req.Model,
			"input":            input,
			"stream":           true,
			"prompt_cache_key": PromptCacheKey(req.CascadeID, acct.Provider, req.Model),
		}
		if req.SystemPrompt != "" {
			p["instructions"] = req.SystemPrompt
		}
		if req.MaxOutputTokens > 0 {
			p["max_output_tokens"] = req.MaxOutputTokens
		}
		if eff != "" && eff != "none" {
			p["reasoning"] = map[string]any{"effort": eff}
		}
		if len(req.Tools) > 0 {
			tools := make([]map[string]any, 0, len(req.Tools))
			for _, t := range req.Tools {
				params, _ := CoerceProtobufSchemaTypes(t.Parameters).(map[string]any)
				if params == nil {
					params = map[string]any{"type": "object", "properties": map[string]any{}}
				}
				tools = append(tools, map[string]any{"type": "function", "name": t.Name, "description": t.Description, "parameters": params})
			}
			p["tools"] = tools
		}
		return p
	}
	msgs := make([]map[string]any, 0, len(req.Messages)+1)
	if req.SystemPrompt != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.SystemPrompt})
	}
	for _, m := range req.Messages {
		var txt, thinking strings.Builder
		var parts []map[string]any
		var toolCalls []map[string]any
		hasImg := false
		for _, p := range m.Parts {
			switch p.Type {
			case "thinking":
				if p.Text != "" {
					thinking.WriteString(p.Text)
				}
				continue
			case "image_url":
				if p.URL != "" {
					hasImg = true
					parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": p.URL}})
				}
			case "tool_use":
				args := p.ArgsJSON
				if args == "" {
					args = "{}"
				}
				cid := p.ID
				if cid == "" {
					cid = "call_" + p.Name
				}
				toolCalls = append(toolCalls, map[string]any{
					"id":       cid,
					"type":     "function",
					"function": map[string]any{"name": p.Name, "arguments": args},
				})
			case "tool_result":
				cid := p.ID
				if cid == "" {
					cid = "call_" + p.Name
				}
				msgs = append(msgs, map[string]any{"role": "tool", "tool_call_id": cid, "content": p.Text})
			default:
				if p.Text != "" {
					txt.WriteString(p.Text)
					parts = append(parts, map[string]any{"type": "text", "text": p.Text})
				}
			}
		}
		if len(toolCalls) > 0 {
			msg := map[string]any{"role": "assistant", "tool_calls": toolCalls}
			if txt.Len() > 0 {
				msg["content"] = txt.String()
			}
			if thinking.Len() > 0 {
				msg["reasoning_content"] = thinking.String()
			}
			msgs = append(msgs, msg)
		} else if hasImg {
			msgs = append(msgs, map[string]any{"role": m.Role, "content": parts})
		} else if txt.Len() > 0 {
			msgs = append(msgs, map[string]any{"role": m.Role, "content": txt.String()})
		}
	}
	out := map[string]any{"model": req.Model, "messages": msgs, "stream": true, "stream_options": map[string]any{"include_usage": true}}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			params, _ := CoerceProtobufSchemaTypes(t.Parameters).(map[string]any)
			if params == nil {
				params = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{"type": "function", "function": map[string]any{"name": t.Name, "description": t.Description, "parameters": params}})
		}
		out["tools"] = tools
	}
	if req.MaxOutputTokens > 0 {
		out["max_completion_tokens"] = req.MaxOutputTokens
	}
	if req.Temperature != nil {
		out["temperature"] = *req.Temperature
	}
	return out
}
