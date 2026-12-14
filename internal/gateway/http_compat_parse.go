package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

func decodeCompatBody(w http.ResponseWriter, r *http.Request, isAnthropic bool) (map[string]any, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		if isMaxBytesError(err) {
			writeCompatError(w, isAnthropic, http.StatusRequestEntityTooLarge, "request body too large")
			return nil, false
		}
		writeCompatError(w, isAnthropic, http.StatusBadRequest, "failed to read request body")
		return nil, false
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		writeCompatError(w, isAnthropic, http.StatusBadRequest, "invalid request JSON")
		return nil, false
	}
	return m, true
}

func buildResponsesOutput(thinking, text string, calls []ContentPart) []map[string]any {
	var out []map[string]any
	if thinking != "" {
		out = append(out, map[string]any{
			"id": "rs_" + generateHexToken(6), "type": "reasoning",
			"summary": []map[string]any{{"type": "summary_text", "text": thinking}},
		})
	}
	if text != "" || len(calls) == 0 {
		out = append(out, map[string]any{
			"id": "msg_" + generateHexToken(6), "type": "message", "status": "completed", "role": "assistant",
			"content": []map[string]any{{"type": "output_text", "text": text, "annotations": []any{}}},
		})
	}
	for _, tc := range calls {
		args := tc.ArgsJSON
		if args == "" {
			args = "{}"
		}
		out = append(out, map[string]any{
			"id": "fc_" + generateHexToken(6), "type": "function_call", "status": "completed",
			"call_id": tc.ID, "name": tc.Name, "arguments": args,
		})
	}
	return out
}

func responsesUsageObj(u UsageStats) map[string]any {
	return map[string]any{
		"input_tokens": u.InputTokens, "output_tokens": u.OutputTokens, "total_tokens": u.InputTokens + u.OutputTokens,
		"input_tokens_details":  map[string]any{"cached_tokens": u.CachedInputTokens},
		"output_tokens_details": map[string]any{"reasoning_tokens": u.ThinkingOutputToken},
	}
}

func parseOpenAICompatRequest(bodyMap map[string]any, isResponses bool) GenerateRequest {
	maxTok := intFromMap(bodyMap, "max_completion_tokens")
	if maxTok <= 0 {
		maxTok = intFromMap(bodyMap, "max_tokens")
	}
	if maxTok <= 0 {
		maxTok = intFromMap(bodyMap, "max_output_tokens")
	}
	req := GenerateRequest{
		CascadeID:       strField(bodyMap, "cascade_id"),
		Model:           strField(bodyMap, "model"),
		ReasoningEffort: parseCompatReasoningEffort(bodyMap),
		MaxOutputTokens: maxTok,
		Stream:          true,
		Tools:           parseCompatTools(bodyMap["tools"]),
		RawBody:         bodyMap,
	}
	if t, ok := bodyMap["temperature"].(float64); ok {
		req.Temperature = &t
	}
	toolNames := map[string]string{}
	if isResponses {
		req.SystemPrompt = extractCompatTextOrBlocks(bodyMap["instructions"])
		if rawIn, hasIn := bodyMap["input"]; hasIn {
			switch iv := rawIn.(type) {
			case string:
				if iv != "" {
					req.Messages = append(req.Messages, Message{Role: "user", Parts: []ContentPart{{Type: "text", Text: iv}}})
				}
			case []any:
				parseResponsesInputItems(iv, &req, toolNames)
			}
		}
		if len(req.Messages) == 0 && bodyMap["messages"] != nil {
			parseCompatMessages(bodyMap["messages"], &req, toolNames)
		}
		return req
	}
	parseCompatMessages(bodyMap["messages"], &req, toolNames)
	return req
}

func parseAnthropicCompatRequest(bodyMap map[string]any) GenerateRequest {
	req := GenerateRequest{
		Model:           strField(bodyMap, "model"),
		SystemPrompt:    extractCompatTextOrBlocks(bodyMap["system"]),
		MaxOutputTokens: intFromMap(bodyMap, "max_tokens"),
		ReasoningEffort: parseCompatReasoningEffort(bodyMap),
		Stream:          true,
		Tools:           parseCompatTools(bodyMap["tools"]),
		RawBody:         bodyMap,
	}
	if t, ok := bodyMap["temperature"].(float64); ok {
		req.Temperature = &t
	}
	if meta, ok := bodyMap["metadata"].(map[string]any); ok {
		req.CascadeID = strField(meta, "user_id")
	}
	if cid := strField(bodyMap, "cascade_id"); cid != "" {
		req.CascadeID = cid
	}
	parseCompatMessages(bodyMap["messages"], &req, map[string]string{})
	return req
}

func parseResponsesInputItems(items []any, req *GenerateRequest, toolNames map[string]string) {
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		switch strings.ToLower(strField(m, "type")) {
		case "function_call":
			cid := strField(m, "call_id")
			if cid == "" {
				cid = strField(m, "id")
			}
			name := strField(m, "name")
			args := strField(m, "arguments")
			if args == "" {
				args = "{}"
			}
			if cid != "" && name != "" {
				toolNames[cid] = name
			}
			req.Messages = append(req.Messages, Message{
				Role:  "assistant",
				Parts: []ContentPart{{Type: "tool_use", ID: cid, Name: name, ArgsJSON: args}},
			})
		case "function_call_output":
			cid := strField(m, "call_id")
			name := strField(m, "name")
			if name == "" {
				name = toolNames[cid]
			}
			outTxt := extractCompatTextOrBlocks(m["output"])
			req.Messages = append(req.Messages, Message{
				Role:  "user",
				Parts: []ContentPart{{Type: "tool_result", ID: cid, Name: name, Text: outTxt}},
			})
		case "reasoning":
			txt := extractCompatTextOrBlocks(m["summary"])
			if txt == "" {
				txt = extractCompatTextOrBlocks(m["content"])
			}
			if txt != "" {
				req.Messages = append(req.Messages, Message{
					Role:  "assistant",
					Parts: []ContentPart{{Type: "thinking", Text: txt}},
				})
			}
		default:
			role := strings.ToLower(strField(m, "role"))
			if role == "" {
				role = "user"
			}
			if role == "system" || role == "developer" {
				if sysTxt := extractCompatTextOrBlocks(m["content"]); sysTxt != "" {
					appendSystemPrompt(req, sysTxt)
				}
				continue
			}
			if parts := parseCompatContentParts(m["content"], req.CascadeID, toolNames); len(parts) > 0 {
				req.Messages = append(req.Messages, Message{Role: role, Parts: parts})
			}
		}
	}
}

func parseCompatMessages(raw any, req *GenerateRequest, toolNames map[string]string) {
	arr, ok := raw.([]any)
	if !ok {
		return
	}
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		role := strings.ToLower(strField(m, "role"))
		if role == "system" || role == "developer" {
			if sysTxt := extractCompatTextOrBlocks(m["content"]); sysTxt != "" {
				appendSystemPrompt(req, sysTxt)
			}
			continue
		}
		if role == "tool" {
			cid := strField(m, "tool_call_id")
			name := strField(m, "name")
			if name == "" {
				name = toolNames[cid]
			}
			txt := extractCompatTextOrBlocks(m["content"])
			req.Messages = append(req.Messages, Message{
				Role:  "user",
				Parts: []ContentPart{{Type: "tool_result", ID: cid, Name: name, Text: txt}},
			})
			continue
		}
		if role == "" {
			role = "user"
		}
		var parts []ContentPart
		if rc := strField(m, "reasoning_content"); rc != "" {
			parts = append(parts, ContentPart{Type: "thinking", Text: rc})
		} else if rs := strField(m, "reasoning"); rs != "" {
			parts = append(parts, ContentPart{Type: "thinking", Text: rs})
		}
		parts = append(parts, parseCompatContentParts(m["content"], req.CascadeID, toolNames)...)
		if tcs, ok := m["tool_calls"].([]any); ok {
			for _, rawTC := range tcs {
				tc, _ := rawTC.(map[string]any)
				if tc == nil {
					continue
				}
				cid := strField(tc, "id")
				fn, _ := tc["function"].(map[string]any)
				name := strField(fn, "name")
				args := "{}"
				if fn != nil {
					if a, _ := fn["arguments"].(string); a != "" {
						args = a
					}
				}
				if cid != "" && name != "" {
					toolNames[cid] = name
				}
				parts = append(parts, ContentPart{Type: "tool_use", ID: cid, Name: name, ArgsJSON: args})
			}
		}
		if len(parts) > 0 {
			req.Messages = append(req.Messages, Message{Role: role, Parts: parts})
		}
	}
}

func parseCompatContentParts(raw any, cascadeID string, toolNames map[string]string) []ContentPart {
	switch v := raw.(type) {
	case string:
		if v == "" {
			return nil
		}
		return []ContentPart{{Type: "text", Text: v}}
	case []any:
		out := make([]ContentPart, 0, len(v))
		for _, item := range v {
			pm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			pt := strings.ToLower(strField(pm, "type"))
			switch pt {
			case "thinking":
				thTxt, _ := pm["thinking"].(string)
				if thTxt == "" {
					thTxt, _ = pm["text"].(string)
				}
				if sig := strField(pm, "signature"); sig != "" && thTxt != "" {
					globalReasoningCache.Store(cascadeID, anthropicThinkingSigKey(thTxt), sig)
				}
				if thTxt != "" {
					out = append(out, ContentPart{Type: "thinking", Text: thTxt})
				}
			case "image_url", "input_image":
				u := ""
				switch iu := pm["image_url"].(type) {
				case string:
					u = strings.TrimSpace(iu)
				case map[string]any:
					u = strField(iu, "url")
				}
				if u != "" {
					out = append(out, ContentPart{Type: "image_url", URL: u})
				}
			case "image":
				if src, ok := pm["source"].(map[string]any); ok {
					switch strings.ToLower(strField(src, "type")) {
					case "base64":
						mime := strField(src, "media_type")
						if mime == "" {
							mime = "image/png"
						}
						if data, _ := src["data"].(string); data != "" {
							out = append(out, ContentPart{Type: "image_url", MimeType: mime, URL: "data:" + mime + ";base64," + data})
						}
					case "url":
						if u := strField(src, "url"); u != "" {
							out = append(out, ContentPart{Type: "image_url", URL: u})
						}
					}
				}
			case "tool_use":
				cid := strField(pm, "id")
				name := strField(pm, "name")
				args := "{}"
				if inp := pm["input"]; inp != nil {
					if b, err := json.Marshal(inp); err == nil {
						args = string(b)
					}
				}
				if cid != "" && name != "" {
					toolNames[cid] = name
				}
				out = append(out, ContentPart{Type: "tool_use", ID: cid, Name: name, ArgsJSON: args})
			case "tool_result":
				cid := strField(pm, "tool_use_id")
				name := strField(pm, "name")
				if name == "" {
					name = toolNames[cid]
				}
				txt := extractCompatTextOrBlocks(pm["content"])
				out = append(out, ContentPart{Type: "tool_result", ID: cid, Name: name, Text: txt})
			default:
				if txt, _ := pm["text"].(string); txt != "" {
					out = append(out, ContentPart{Type: "text", Text: txt})
				}
			}
		}
		return out
	}
	return nil
}

func extractCompatTextOrBlocks(raw any) string {
	switch v := raw.(type) {
	case string:
		return v
	case []any:
		var sb strings.Builder
		for _, item := range v {
			if pm, ok := item.(map[string]any); ok {
				t, _ := pm["text"].(string)
				if t == "" {
					t, _ = pm["output_text"].(string)
				}
				if t != "" {
					if sb.Len() > 0 {
						sb.WriteByte('\n')
					}
					sb.WriteString(t)
				}
			}
		}
		return sb.String()
	}
	return ""
}

func appendSystemPrompt(req *GenerateRequest, s string) {
	if s == "" {
		return
	}
	if req.SystemPrompt != "" {
		req.SystemPrompt += "\n\n"
	}
	req.SystemPrompt += s
}

func parseCompatTools(raw any) []ToolDecl {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	out := make([]ToolDecl, 0, len(arr))
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		var name, desc string
		var params map[string]any
		if fn, ok := m["function"].(map[string]any); ok {
			name = strField(fn, "name")
			desc, _ = fn["description"].(string)
			params, _ = fn["parameters"].(map[string]any)
		} else {
			name = strField(m, "name")
			desc, _ = m["description"].(string)
			params, _ = m["parameters"].(map[string]any)
			if params == nil {
				params, _ = m["input_schema"].(map[string]any)
			}
		}
		if name != "" {
			out = append(out, ToolDecl{Name: name, Description: desc, Parameters: params})
		}
	}
	return out
}

func parseCompatReasoningEffort(bodyMap map[string]any) string {
	if eff := strField(bodyMap, "reasoning_effort"); eff != "" {
		return eff
	}
	if r, ok := bodyMap["reasoning"].(map[string]any); ok {
		if eff := strField(r, "effort"); eff != "" {
			return eff
		}
	}
	if th, ok := bodyMap["thinking"].(map[string]any); ok {
		switch strings.ToLower(strField(th, "type")) {
		case "disabled":
			return "none"
		case "adaptive":
			return "medium"
		case "enabled":
			bt := intFromMap(th, "budget_tokens")
			switch {
			case bt > 0 && bt <= 2048:
				return "low"
			case bt > 8192:
				return "high"
			default:
				return "medium"
			}
		}
	}
	return ""
}
