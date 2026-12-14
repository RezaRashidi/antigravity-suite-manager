package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

var (
	reArtifactBrainCascade = regexp.MustCompile(`Artifact Directory Path:[^\n]*[/\\]brain[/\\]([0-9a-fA-F-]{8,64})`)
	cascadeFieldNames      = []string{"cascadeId", "conversationId", "cascade_id", "conversation_id", "trajectoryId"}
)

func firstCascadeField(m map[string]any) string {
	if m == nil {
		return ""
	}
	for _, k := range cascadeFieldNames {
		if s, _ := m[k].(string); strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func collectBodyTextsForCascade(body map[string]any) []string {
	if body == nil {
		return nil
	}
	var out []string
	inner, _ := body["request"].(map[string]any)
	for _, scope := range []map[string]any{body, inner} {
		if scope == nil {
			continue
		}
		if sys, ok := scope["systemInstruction"].(map[string]any); ok {
			if t := extractPartsText(sys["parts"]); t != "" {
				out = append(out, t)
			}
		} else if sysStr, _ := scope["system"].(string); sysStr != "" {
			out = append(out, sysStr)
		}
		if contents, ok := scope["contents"].([]any); ok {
			for _, c := range contents {
				cm, okC := c.(map[string]any)
				if !okC {
					continue
				}
				if t := extractPartsText(cm["parts"]); t != "" {
					out = append(out, t)
				}
			}
		}
	}
	return out
}

// ExtractCascadeID resolves a conversation/cascade identifier from headers, query params, JSON body fields,
// systemInstruction/text brain path markers, or known bound cascade IDs in CachedStore.
func ExtractCascadeID(r *http.Request, body map[string]any) string {
	return extractCascadeIDWithStore(r, body, nil)
}

func extractCascadeIDWithStore(r *http.Request, body map[string]any, store *accounts.CachedStore) string {
	if r != nil {
		for _, hdr := range []string{"X-Antigravity-Cascade-Id", "X-Cascade-Id"} {
			if v := strings.TrimSpace(r.Header.Get(hdr)); v != "" {
				return v
			}
		}
		q := r.URL.Query()
		for _, k := range cascadeFieldNames {
			if v := strings.TrimSpace(q.Get(k)); v != "" {
				return v
			}
		}
	}
	if body != nil {
		if cid := firstCascadeField(body); cid != "" {
			return cid
		}
		if meta, ok := body["metadata"].(map[string]any); ok {
			if cid := firstCascadeField(meta); cid != "" {
				return cid
			}
		}
		if inner, ok := body["request"].(map[string]any); ok {
			if cid := firstCascadeField(inner); cid != "" {
				return cid
			}
			if meta, ok := inner["metadata"].(map[string]any); ok {
				if cid := firstCascadeField(meta); cid != "" {
					return cid
				}
			}
		}
	}
	texts := collectBodyTextsForCascade(body)
	for _, t := range texts {
		if m := reArtifactBrainCascade.FindStringSubmatch(t); len(m) == 2 {
			return strings.TrimSpace(m[1])
		}
	}
	if len(texts) > 0 {
		if store == nil {
			store = accounts.GetCachedStore()
		}
		if store != nil && len(store.Bindings) > 0 {
			joined := strings.Join(texts, "\n")
			for cid := range store.Bindings {
				if strings.HasPrefix(cid, "__") || len(cid) < 8 || cid == "default" {
					continue
				}
				if strings.Contains(joined, cid) {
					return cid
				}
			}
		}
	}
	return ""
}

func extractToolParameters(dm map[string]any) map[string]any {
	var rawParams any
	if p, ok := dm["parameters"]; ok && p != nil {
		if pm, isMap := p.(map[string]any); !isMap || len(pm) > 0 {
			rawParams = p
		}
	}
	if rawParams == nil {
		if p, ok := dm["parametersJsonSchema"]; ok && p != nil {
			rawParams = p
		} else if p, ok := dm["parameters_json_schema"]; ok && p != nil {
			rawParams = p
		}
	}
	if s, ok := rawParams.(string); ok && strings.TrimSpace(s) != "" {
		var parsed any
		if json.Unmarshal([]byte(s), &parsed) == nil {
			rawParams = parsed
		}
	}
	params, _ := CoerceProtobufSchemaTypes(rawParams).(map[string]any)
	return params
}

func parseCloudCodeRequest(r *http.Request, body map[string]any) GenerateRequest {
	req := GenerateRequest{
		CascadeID: extractCascadeIDWithStore(r, body, nil),
		Stream:    true,
		RawBody:   body,
	}
	if body == nil {
		return req
	}
	if m, _ := body["model"].(string); m != "" {
		req.Model = strings.TrimPrefix(strings.TrimSpace(m), "models/")
	}
	inner, _ := body["request"].(map[string]any)
	if inner == nil {
		inner = body
	}

	if sys, ok := inner["systemInstruction"].(map[string]any); ok {
		req.SystemPrompt = extractPartsText(sys["parts"])
	} else if sysStr, _ := inner["system"].(string); sysStr != "" {
		req.SystemPrompt = sysStr
	}

	if gc, ok := inner["generationConfig"].(map[string]any); ok {
		if t, ok := gc["temperature"].(float64); ok {
			req.Temperature = &t
		}
		if mo, ok := gc["maxOutputTokens"].(float64); ok && mo > 0 {
			req.MaxOutputTokens = int(mo)
		}
		if tc, ok := gc["thinkingConfig"].(map[string]any); ok {
			if tl, _ := tc["thinkingLevel"].(string); tl != "" {
				req.ReasoningEffort = strings.ToLower(strings.TrimSpace(tl))
			} else if tb, ok := tc["thinkingBudget"].(float64); ok && tb > 0 {
				switch {
				case tb <= 2500:
					req.ReasoningEffort = "low"
				case tb <= 10000:
					req.ReasoningEffort = "medium"
				default:
					req.ReasoningEffort = "high"
				}
			}
		}
	}

	if rawTools, ok := inner["tools"].([]any); ok {
		for _, tItem := range rawTools {
			tm, ok := tItem.(map[string]any)
			if !ok {
				continue
			}
			if decls, ok := tm["functionDeclarations"].([]any); ok {
				for _, dItem := range decls {
					dm, ok := dItem.(map[string]any)
					if !ok {
						continue
					}
					name, _ := dm["name"].(string)
					if strings.TrimSpace(name) == "" {
						continue
					}
					desc, _ := dm["description"].(string)
					params := extractToolParameters(dm)
					req.Tools = append(req.Tools, ToolDecl{Name: name, Description: desc, Parameters: params})
				}
			}
		}
	}

	callQueue := map[string][]string{}
	callSeq := map[string]int{}
	if contents, ok := inner["contents"].([]any); ok {
		for _, c := range contents {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			role, _ := cm["role"].(string)
			if role == "model" {
				role = "assistant"
			}
			if role == "" {
				role = "user"
			}
			var parts []ContentPart
			var lastThoughtSig string
			if pArr, ok := cm["parts"].([]any); ok {
				for _, rp := range pArr {
					pm, ok := rp.(map[string]any)
					if !ok {
						continue
					}
					if sig, _ := pm["thoughtSignature"].(string); sig != "" {
						lastThoughtSig = sig
					} else if sig, _ := pm["thought_signature"].(string); sig != "" {
						lastThoughtSig = sig
					}
					if t, _ := pm["text"].(string); t != "" {
						if thought, _ := pm["thought"].(bool); thought {
							parts = append(parts, ContentPart{Type: "thinking", Text: t})
						} else {
							parts = append(parts, ContentPart{Type: "text", Text: t})
						}
					} else if idObj, ok := pm["inlineData"].(map[string]any); ok {
						mime, _ := idObj["mimeType"].(string)
						if mime == "" {
							mime = "image/png"
						}
						if dataStr, _ := idObj["data"].(string); dataStr != "" {
							parts = append(parts, ContentPart{
								Type:     "image_url",
								MimeType: mime,
								URL:      "data:" + mime + ";base64," + dataStr,
							})
						}
					} else if fdObj, ok := pm["fileData"].(map[string]any); ok {
						mime, _ := fdObj["mimeType"].(string)
						uri, _ := fdObj["fileUri"].(string)
						if uri != "" {
							parts = append(parts, ContentPart{Type: "image_url", MimeType: mime, URL: uri})
						}
					} else if fc, ok := pm["functionCall"].(map[string]any); ok {
						name, _ := fc["name"].(string)
						id, _ := fc["id"].(string)
						callSeq[name]++
						if id == "" {
							id = fmt.Sprintf("call_%s_%d", name, callSeq[name])
						}
						callQueue[name] = append(callQueue[name], id)
						if sig := lastThoughtSig; sig != "" {
							globalReasoningCache.Store(req.CascadeID, id, sig)
						}
						argsRaw := "{}"
						if argsObj := fc["args"]; argsObj != nil {
							if b, err := json.Marshal(argsObj); err == nil {
								argsRaw = string(b)
							}
						}
						parts = append(parts, ContentPart{Type: "tool_use", ID: id, Name: name, ArgsJSON: argsRaw})
					} else if fr, ok := pm["functionResponse"].(map[string]any); ok {
						name, _ := fr["name"].(string)
						id, _ := fr["id"].(string)
						if id == "" {
							if q := callQueue[name]; len(q) > 0 {
								id = q[0]
								callQueue[name] = q[1:]
							} else {
								id = "call_" + name
							}
						}
						respTxt := ""
						if respObj := fr["response"]; respObj != nil {
							if b, err := json.Marshal(respObj); err == nil {
								respTxt = string(b)
							}
						}
						parts = append(parts, ContentPart{Type: "tool_result", ID: id, Name: name, Text: respTxt})
					}
				}
			}
			if len(parts) > 0 {
				req.Messages = append(req.Messages, Message{Role: role, Parts: parts})
			}
		}
	}
	return req
}

func extractPartsText(raw any) string {
	arr, ok := raw.([]any)
	if !ok {
		return ""
	}
	var sb strings.Builder
	for _, p := range arr {
		if pm, ok := p.(map[string]any); ok {
			if t, _ := pm["text"].(string); t != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(t)
			}
		}
	}
	return sb.String()
}

func decodeDataURL(u string) (mimeType, base64Data string, ok bool) {
	if !strings.HasPrefix(u, "data:") {
		return "", "", false
	}
	comma := strings.IndexByte(u, ',')
	if comma <= 5 {
		return "", "", false
	}
	meta := u[5:comma]
	data := u[comma+1:]
	semi := strings.IndexByte(meta, ';')
	mime := meta
	if semi >= 0 {
		mime = meta[:semi]
	}
	if mime == "" {
		mime = "image/png"
	}
	return mime, data, true
}
