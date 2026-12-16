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

// GeminiBYOKAdapter talks natively to Google Generative Language API using x-goog-api-key (no Bearer header).
type GeminiBYOKAdapter struct {
	Client HTTPDoer
}

// ID returns the canonical Gemini BYOK adapter identifier.
func (a *GeminiBYOKAdapter) ID() string { return "gemini_api_key" }

// ClassifyError maps a Gemini API HTTP failure into a failover ErrorDecision.
func (a *GeminiBYOKAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}

// FetchCatalog queries Google Generative Language /models and returns filtered chat ModelSpecs.
func (a *GeminiBYOKAdapter) FetchCatalog(ctx context.Context, acct AccountRef) ([]ModelSpec, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models?pageSize=200", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", acct.APIKey)
	applyCustomHeaders(req, acct.CustomHeaders)
	resp, err := resolveAdapterClient(a.Client, acct.AllowUnauth).Do(req)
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
		if id != "" && !reNonChatGemini.MatchString(id) {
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

// StreamGenerate calls Gemini streamGenerateContent?alt=sse natively and emits StreamChunks.
func (a *GeminiBYOKAdapter) StreamGenerate(ctx context.Context, acct AccountRef, req GenerateRequest, emit EventSink) (UsageStats, error) {
	base := strings.TrimRight(strings.TrimSpace(acct.BaseURL), "/")
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	u := fmt.Sprintf("%s/models/%s:streamGenerateContent?alt=sse", base, req.Model)

	rawBody := req.RawNativeBody
	if len(rawBody) == 0 {
		contents := make([]map[string]any, 0, len(req.Messages))
		for _, m := range req.Messages {
			role := "user"
			if m.Role == "assistant" || m.Role == "model" {
				role = "model"
			}
			parts := make([]map[string]any, 0, len(m.Parts))
			for _, p := range m.Parts {
				switch p.Type {
				case "thinking":
					if p.Text != "" {
						parts = append(parts, map[string]any{"text": p.Text, "thought": true})
					}
				case "image_url":
					if mime, b64, ok := decodeDataURL(p.URL); ok {
						parts = append(parts, map[string]any{"inlineData": map[string]any{"mimeType": mime, "data": b64}})
					} else if isSafeRemoteMediaURI(p.URL) {
						// Pass HTTPS/GCS URIs via Gemini fileData without server-side fetching (avoids SSRF).
						mime := strings.TrimSpace(p.MimeType)
						if mime == "" {
							mime = inferImageMimeFromURL(p.URL)
						}
						parts = append(parts, map[string]any{"fileData": map[string]any{"mimeType": mime, "fileUri": p.URL}})
					}
				case "tool_use":
					var args any = map[string]any{}
					if p.ArgsJSON != "" {
						_ = json.Unmarshal([]byte(p.ArgsJSON), &args)
					}
					fcObj := map[string]any{"name": p.Name, "args": args}
					if p.ID != "" {
						fcObj["id"] = p.ID
					}
					partObj := map[string]any{"functionCall": fcObj}
					if sig := globalReasoningCache.Lookup(req.CascadeID, p.ID); sig != "" {
						partObj["thoughtSignature"] = sig
					}
					parts = append(parts, partObj)
				case "tool_result":
					var respObj map[string]any = map[string]any{"result": p.Text}
					trimmed := strings.TrimSpace(p.Text)
					if trimmed != "" && (strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[")) {
						var parsed any
						if json.Unmarshal([]byte(trimmed), &parsed) == nil {
							switch v := parsed.(type) {
							case map[string]any:
								respObj = v
							default:
								// Gemini functionResponse.response must be a protobuf Struct (JSON object), never an array/scalar.
								respObj = map[string]any{"result": v}
							}
						}
					}
					frObj := map[string]any{"name": p.Name, "response": respObj}
					if p.ID != "" {
						frObj["id"] = p.ID
					}
					parts = append(parts, map[string]any{"functionResponse": frObj})
				default:
					if p.Text != "" {
						parts = append(parts, map[string]any{"text": p.Text})
					}
				}
			}
			if len(parts) > 0 {
				contents = append(contents, map[string]any{"role": role, "parts": parts})
			}
		}

		payload := map[string]any{"contents": contents}
		isGemma := strings.HasPrefix(strings.ToLower(req.Model), "gemma-")
		if req.SystemPrompt != "" {
			if isGemma {
				if len(contents) > 0 {
					if parts, ok := contents[0]["parts"].([]map[string]any); ok {
						contents[0]["parts"] = append([]map[string]any{{"text": req.SystemPrompt + "\n\n"}}, parts...)
					}
				} else {
					payload["contents"] = []map[string]any{{"role": "user", "parts": []map[string]any{{"text": req.SystemPrompt}}}}
				}
			} else {
				payload["systemInstruction"] = map[string]any{"parts": []map[string]any{{"text": req.SystemPrompt}}}
			}
		}
		if len(req.Tools) > 0 {
			decls := make([]map[string]any, 0, len(req.Tools))
			for _, t := range req.Tools {
				d := map[string]any{"name": t.Name, "description": t.Description}
				if t.Parameters != nil {
					d["parameters"] = CoerceProtobufSchemaTypes(t.Parameters)
				}
				decls = append(decls, d)
			}
			payload["tools"] = []map[string]any{{"functionDeclarations": decls}}
		}
		genCfg := map[string]any{}
		if req.Temperature != nil {
			genCfg["temperature"] = *req.Temperature
		}
		if req.MaxOutputTokens > 0 {
			genCfg["maxOutputTokens"] = req.MaxOutputTokens
		}
		if !isGemma && isThinkingGemini(req.Model) && req.ReasoningEffort != "" && req.ReasoningEffort != "none" {
			lowMod := strings.ToLower(req.Model)
			if strings.Contains(lowMod, "gemini-3") || strings.Contains(lowMod, "gemini-4") {
				lvl := "MEDIUM"
				switch strings.ToLower(req.ReasoningEffort) {
				case "minimal":
					lvl = "MINIMAL"
				case "low":
					lvl = "LOW"
				case "high", "xhigh", "max":
					lvl = "HIGH"
				}
				genCfg["thinkingConfig"] = map[string]any{"includeThoughts": true, "thinkingLevel": lvl}
			} else {
				budget := 8192
				switch strings.ToLower(req.ReasoningEffort) {
				case "low", "minimal":
					budget = 2048
				case "high", "xhigh", "max":
					budget = 24576
				}
				genCfg["thinkingConfig"] = map[string]any{"includeThoughts": true, "thinkingBudget": budget}
			}
		}
		if len(genCfg) > 0 {
			payload["generationConfig"] = genCfg
		}
		rawBody, _ = json.Marshal(payload)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(rawBody))
	if err != nil {
		return UsageStats{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept-Encoding", "identity")
	httpReq.Header.Set("x-goog-api-key", acct.APIKey)
	applyCustomHeaders(httpReq, acct.CustomHeaders)

	resp, err := resolveAdapterClient(a.Client, acct.AllowUnauth).Do(httpReq)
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
	var lastThoughtSig string
	err = StreamSSEEvents(ctx, decBody, func(_, data string) error {
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) != nil {
			return nil
		}
		var chunk StreamChunk
		if um, ok := obj["usageMetadata"].(map[string]any); ok {
			usage.InputTokens = intFromMap(um, "promptTokenCount")
			usage.OutputTokens = intFromMap(um, "candidatesTokenCount")
			usage.CachedInputTokens = intFromMap(um, "cachedContentTokenCount")
			usage.ThinkingOutputToken = intFromMap(um, "thoughtsTokenCount")
			chunk.Usage = &UsageStats{
				InputTokens:         usage.InputTokens,
				OutputTokens:        usage.OutputTokens,
				CachedInputTokens:   usage.CachedInputTokens,
				ThinkingOutputToken: usage.ThinkingOutputToken,
			}
		}
		if cands, ok := obj["candidates"].([]any); ok && len(cands) > 0 {
			if c0, ok := cands[0].(map[string]any); ok {
				if content, ok := c0["content"].(map[string]any); ok {
					if parts, ok := content["parts"].([]any); ok {
						for _, rp := range parts {
							pm, _ := rp.(map[string]any)
							if sig, _ := pm["thoughtSignature"].(string); sig != "" {
								lastThoughtSig = sig
							} else if sig, _ := pm["thought_signature"].(string); sig != "" {
								lastThoughtSig = sig
							}
							if fc, ok := pm["functionCall"].(map[string]any); ok {
								name, _ := fc["name"].(string)
								id, _ := fc["id"].(string)
								if id == "" {
									id = "call_" + name
								}
								sig := lastThoughtSig
								if partSig, _ := pm["thoughtSignature"].(string); partSig != "" {
									sig = partSig
								} else if partSig, _ := pm["thought_signature"].(string); partSig != "" {
									sig = partSig
								}
								if sig != "" {
									globalReasoningCache.Store(req.CascadeID, id, sig)
								}
								argsRaw := "{}"
								if argsObj := fc["args"]; argsObj != nil {
									if b, err := json.Marshal(argsObj); err == nil {
										argsRaw = string(b)
									}
								}
								chunk.ToolCalls = append(chunk.ToolCalls, ContentPart{Type: "tool_use", ID: id, Name: name, ArgsJSON: argsRaw})
								continue
							}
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

func isSafeRemoteMediaURI(raw string) bool {
	u := strings.TrimSpace(raw)
	return strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "gs://")
}

func inferImageMimeFromURL(raw string) string {
	low := strings.ToLower(strings.SplitN(raw, "?", 2)[0])
	switch {
	case strings.HasSuffix(low, ".png"):
		return "image/png"
	case strings.HasSuffix(low, ".webp"):
		return "image/webp"
	case strings.HasSuffix(low, ".gif"):
		return "image/gif"
	default:
		return "image/jpeg"
	}
}
