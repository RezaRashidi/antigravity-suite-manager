package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

const defaultCodexResponsesURL = "https://chatgpt.com/backend-api/codex"

func resolveOpenAIEndpoint(base string, useResponses bool) string {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if useResponses {
		if strings.HasSuffix(trimmed, "/responses") {
			return trimmed
		}
		for _, suffix := range []string{"/chat/completions", "/completions"} {
			trimmed = strings.TrimSuffix(trimmed, suffix)
		}
		return trimmed + "/responses"
	}
	if strings.HasSuffix(trimmed, "/chat/completions") {
		return trimmed
	}
	for _, suffix := range []string{"/responses", "/completions"} {
		trimmed = strings.TrimSuffix(trimmed, suffix)
	}
	return trimmed + "/chat/completions"
}

var protoSchemaTypeMap = map[int]string{
	1: "string",
	2: "number",
	3: "integer",
	4: "boolean",
	5: "array",
	6: "object",
	7: "null",
}

var integerSchemaFields = []string{"minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minContains", "maxContains"}
var numberSchemaFields = []string{"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"}

func hasSchemaCombinator(m map[string]any) bool {
	return m["anyOf"] != nil || m["oneOf"] != nil || m["allOf"] != nil ||
		m["not"] != nil || m["if"] != nil || m["then"] != nil || m["else"] != nil
}

func normalizeSchemaTypeValue(raw any, m map[string]any) (string, bool) {
	inferUnspecified := func() (string, bool) {
		if _, hasProps := m["properties"].(map[string]any); hasProps {
			return "object", true
		}
		if m["items"] != nil {
			return "array", true
		}
		if m["enum"] != nil || m["const"] != nil || hasSchemaCombinator(m) {
			return "", false
		}
		return "string", true
	}
	switch tv := raw.(type) {
	case float64:
		if mapped, ok := protoSchemaTypeMap[int(tv)]; ok {
			return mapped, true
		}
		if int(tv) == 0 {
			return inferUnspecified()
		}
		return "string", true
	case int:
		if mapped, ok := protoSchemaTypeMap[tv]; ok {
			return mapped, true
		}
		if tv == 0 {
			return inferUnspecified()
		}
		return "string", true
	case string:
		low := strings.ToLower(strings.TrimSpace(tv))
		if num, err := strconv.Atoi(low); err == nil {
			if mapped, ok := protoSchemaTypeMap[num]; ok {
				return mapped, true
			}
			if num == 0 {
				return inferUnspecified()
			}
			return "string", true
		}
		low = strings.TrimPrefix(low, "type_")
		switch low {
		case "float", "double":
			return "number", true
		case "int", "int32", "int64", "uint32", "uint64", "sint32", "sint64":
			return "integer", true
		case "bool":
			return "boolean", true
		case "unspecified":
			return inferUnspecified()
		default:
			if low == "" {
				return "", false
			}
			return low, true
		}
	}
	return "", false
}

// CoerceProtobufSchemaTypes recursively converts protobuf OpenAPI Type enums and string-encoded
// integer/number schema constraints (e.g. maxItems: "12") into valid JSON Schema types without mutating caller inputs.
func CoerceProtobufSchemaTypes(node any) any {
	m, ok := node.(map[string]any)
	if !ok {
		if arr, okArr := node.([]any); okArr {
			outArr := make([]any, len(arr))
			for i, item := range arr {
				outArr[i] = CoerceProtobufSchemaTypes(item)
			}
			return outArr
		}
		return node
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	if rawT, hasT := out["type"]; hasT {
		if arr, okArr := rawT.([]any); okArr {
			var mapped []string
			seen := map[string]bool{}
			for _, item := range arr {
				if norm, keep := normalizeSchemaTypeValue(item, out); keep && !seen[norm] {
					seen[norm] = true
					mapped = append(mapped, norm)
				}
			}
			if len(mapped) > 0 {
				out["type"] = mapped
			} else {
				delete(out, "type")
			}
		} else if norm, keep := normalizeSchemaTypeValue(rawT, out); keep {
			out["type"] = norm
		} else {
			delete(out, "type")
		}
	}
	for _, k := range integerSchemaFields {
		if rawV, exists := out[k]; exists {
			if _, isMap := rawV.(map[string]any); isMap {
				continue
			}
			switch v := rawV.(type) {
			case string:
				if parsed, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil {
					out[k] = parsed
				} else {
					delete(out, k)
				}
			case float64:
				out[k] = int64(v)
			case int:
				out[k] = int64(v)
			case int64:
			default:
				delete(out, k)
			}
		}
	}
	for _, k := range numberSchemaFields {
		if rawV, exists := out[k]; exists {
			if _, isMap := rawV.(map[string]any); isMap {
				continue
			}
			switch v := rawV.(type) {
			case string:
				if parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					out[k] = parsed
				} else {
					delete(out, k)
				}
			case float64, int, int64:
			default:
				delete(out, k)
			}
		}
	}
	delete(out, "$schema")

	for _, mapKey := range []string{"properties", "patternProperties", "$defs", "definitions", "dependentSchemas"} {
		if subMap, ok := out[mapKey].(map[string]any); ok {
			clonedSub := make(map[string]any, len(subMap))
			for k, v := range subMap {
				clonedSub[k] = CoerceProtobufSchemaTypes(v)
			}
			out[mapKey] = clonedSub
		}
	}
	for _, singleKey := range []string{"items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"} {
		if sub, exists := out[singleKey]; exists {
			if singleKey == "additionalProperties" {
				if apMap, ok := sub.(map[string]any); ok {
					out[singleKey] = CoerceProtobufSchemaTypes(apMap)
				}
				continue
			}
			out[singleKey] = CoerceProtobufSchemaTypes(sub)
		}
	}
	for _, arrKey := range []string{"anyOf", "oneOf", "allOf", "prefixItems"} {
		if arr, ok := out[arrKey].([]any); ok {
			clonedArr := make([]any, len(arr))
			for i, v := range arr {
				clonedArr[i] = CoerceProtobufSchemaTypes(v)
			}
			out[arrKey] = clonedArr
		}
	}
	return out
}

func decorateCodexPayload(acct AccountRef, req GenerateRequest, bodyMap map[string]any) {
	key := PromptCacheKey(req.CascadeID, "codex", req.Model)
	bodyMap["store"] = false
	bodyMap["prompt_cache_key"] = key
	bodyMap["parallel_tool_calls"] = true
	// Note: originator and session_id MUST NEVER be sent in Codex JSON body (causes HTTP 400 Unsupported parameter);
	// they are sent strictly as HTTP headers in doStreamPost.
	delete(bodyMap, "session_id")
	delete(bodyMap, "originator")
	instr := strings.TrimSpace(req.SystemPrompt)
	if instr == "" {
		instr = "You are Codex, a coding assistant."
	}
	bodyMap["instructions"] = instr
	delete(bodyMap, "temperature")
	delete(bodyMap, "max_output_tokens")
	sum := strings.ToLower(strings.TrimSpace(acct.ReasoningSummary))
	if sum != "auto" && sum != "detailed" && sum != "concise" {
		sum = "detailed"
	}
	if r, ok := bodyMap["reasoning"].(map[string]any); ok {
		if _, hasSum := r["summary"]; !hasSum {
			r["summary"] = sum
		}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			params, _ := CoerceProtobufSchemaTypes(t.Parameters).(map[string]any)
			if params == nil {
				params = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{
				"type":        "function",
				"name":        t.Name,
				"description": t.Description,
				"parameters":  params,
			})
		}
		bodyMap["tools"] = tools
	}
	_ = acct
}

func (a *OpenAIAdapter) doStreamPost(ctx context.Context, acct AccountRef, endpoint string, bodyMap map[string]any) (*http.Response, io.ReadCloser, []byte, error) {
	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return nil, nil, nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return nil, nil, nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")
	httpReq.Header.Set("Accept-Encoding", "identity")
	key := acct.APIKey
	if key == "" {
		key = acct.AccessToken
	}
	if key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}
	isCodex := a.ID() == "codex" || strings.EqualFold(acct.APIType, "codex")
	if isCodex {
		httpReq.Header.Set("originator", "codex_cli_rs")
		if pk, _ := bodyMap["prompt_cache_key"].(string); pk != "" {
			httpReq.Header.Set("session_id", pk)
		}
	} else {
		applyPresetHeaders(httpReq, endpoint, acct)
	}
	for k, v := range acct.CustomHeaders {
		if !strings.EqualFold(k, "Host") {
			httpReq.Header.Set(k, v)
		}
	}
	doer := resolveAdapterClient(a.Client, acct.AllowUnauth)
	resp, err := doer.Do(httpReq)
	if err != nil {
		return nil, nil, nil, err
	}
	if isCodex {
		accounts.UpdateCodexQuotasFromHeaders(acct.Email, resp.Header)
	}
	decBody, dErr := OpenDecodedBody(resp)
	if dErr != nil {
		return nil, nil, nil, dErr
	}
	if resp.StatusCode >= 400 {
		errRaw, _ := io.ReadAll(io.LimitReader(decBody, 64*1024))
		_ = decBody.Close()
		return resp, nil, errRaw, nil
	}
	return resp, decBody, nil, nil
}

func (a *OpenAIAdapter) postStreamWith400Fallback(ctx context.Context, acct AccountRef, endpoint string, bodyMap map[string]any) (*http.Response, io.ReadCloser, error) {
	isCodex := a.ID() == "codex" || strings.EqualFold(acct.APIType, "codex")
	for attempt := 0; attempt < 4; attempt++ {
		resp, decBody, errRaw, err := a.doStreamPost(ctx, acct, endpoint, bodyMap)
		if err != nil {
			return nil, nil, err
		}
		if decBody != nil {
			if isCodex && acct.Email != "" {
				accounts.ClearAccountUnhealthyDisk(acct.Email, "")
			}
			return resp, decBody, nil
		}
		if resp.StatusCode == http.StatusUnauthorized && isCodex && attempt == 0 && acct.RefreshToken != "" {
			if fresh, rErr := accounts.RefreshCodexToken(ctx, nil, &accounts.RawAccountRecord{
				Email:        acct.Email,
				Provider:     "codex_oauth",
				RefreshToken: redact.Secret(acct.RefreshToken),
			}); rErr == nil && fresh != "" {
				acct.AccessToken = fresh
				continue
			}
		}
		// Safe HTTP 400 retry before headers flush when model rejects temperature, max_completion_tokens, stream_options, prompt_cache_key, or reasoning.summary
		if resp.StatusCode == http.StatusBadRequest && attempt < 3 {
			low := strings.ToLower(string(errRaw))
			retried := false
			if strings.Contains(low, "max_completion_tokens") {
				if v, had := bodyMap["max_completion_tokens"]; had {
					delete(bodyMap, "max_completion_tokens")
					if _, hasMax := bodyMap["max_tokens"]; !hasMax {
						bodyMap["max_tokens"] = v
					}
					retried = true
				}
			}
			if strings.Contains(low, "temperature") {
				if _, had := bodyMap["temperature"]; had {
					delete(bodyMap, "temperature")
					retried = true
				}
			}
			if strings.Contains(low, "stream_options") {
				if _, had := bodyMap["stream_options"]; had {
					delete(bodyMap, "stream_options")
					retried = true
				}
			}
			if strings.Contains(low, "prompt_cache_key") {
				if _, had := bodyMap["prompt_cache_key"]; had {
					delete(bodyMap, "prompt_cache_key")
					retried = true
				}
			}
			if strings.Contains(low, "summary") || strings.Contains(low, "reasoning") {
				if r, ok := bodyMap["reasoning"].(map[string]any); ok {
					if r["summary"] == "detailed" {
						r["summary"] = "auto"
						retried = true
					} else if _, had := r["summary"]; had {
						delete(r, "summary")
						retried = true
					}
				}
			}
			if retried {
				continue
			}
		}
		return nil, nil, &UpstreamHTTPError{Decision: a.ClassifyError(resp.StatusCode, errRaw)}
	}
	return nil, nil, &UpstreamHTTPError{Decision: classifyHTTPStatus(http.StatusBadRequest, []byte("bad request"))}
}
