package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/anthropics/anthropic-sdk-go"
	"github.com/anthropics/anthropic-sdk-go/shared/constant"
)

func (d *DaemonServer) handleOpenAICompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeCompatError(w, false, http.StatusMethodNotAllowed, "POST required")
		return
	}
	bodyMap, ok := decodeCompatBody(w, r, false)
	if !ok {
		return
	}
	isResponses := strings.HasSuffix(strings.TrimRight(r.URL.Path, "/"), "/responses")
	routeKind := "chat"
	if isResponses {
		routeKind = "responses"
	}
	req := parseOpenAICompatRequest(bodyMap, isResponses)
	acct, backups, errCode, errMsg := d.resolveCompatAccountAndBackups(r, compatAccountOpts{
		RouteKind: routeKind,
		Provider:  strField(bodyMap, "provider"),
		APIKey:    strField(bodyMap, "api_key"),
		BaseURL:   strField(bodyMap, "base_url"),
		Account:   strField(bodyMap, "account"),
		Model:     req.Model,
	})
	if errCode != 0 {
		writeCompatError(w, false, errCode, errMsg)
		return
	}
	clientStream, _ := boolField(bodyMap, "stream")
	if isResponses {
		d.executeResponsesCompat(w, r, acct, backups, req, clientStream)
		return
	}
	d.executeChatCompat(w, r, acct, backups, req, clientStream)
}

func (d *DaemonServer) handleAnthropicCompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeCompatError(w, true, http.StatusMethodNotAllowed, "POST required")
		return
	}
	bodyMap, ok := decodeCompatBody(w, r, true)
	if !ok {
		return
	}
	req := parseAnthropicCompatRequest(bodyMap)
	acct, backups, errCode, errMsg := d.resolveCompatAccountAndBackups(r, compatAccountOpts{
		RouteKind: "messages",
		Provider:  strField(bodyMap, "provider"),
		APIKey:    strField(bodyMap, "api_key"),
		BaseURL:   strField(bodyMap, "base_url"),
		Account:   strField(bodyMap, "account"),
		Model:     req.Model,
	})
	if errCode != 0 {
		writeCompatError(w, true, errCode, errMsg)
		return
	}
	clientStream, _ := boolField(bodyMap, "stream")
	d.executeAnthropicCompat(w, r, acct, backups, req, clientStream)
}

type compatCollected struct {
	text     string
	thinking string
	calls    []ContentPart
	finish   string
	usage    UsageStats
}

func (d *DaemonServer) collectCompatNonStream(r *http.Request, primary AccountRef, backups []AccountRef, req GenerateRequest) (compatCollected, error) {
	var text, thinking strings.Builder
	var calls []ContentPart
	var finish string
	_, usage, err := d.pool.ExecuteStream(r.Context(), primary, backups, req, func(ch StreamChunk) error {
		text.WriteString(ch.Text)
		thinking.WriteString(ch.Thinking)
		calls = append(calls, ch.ToolCalls...)
		if ch.FinishReason != "" {
			finish = ch.FinishReason
		}
		return nil
	})
	return compatCollected{text: text.String(), thinking: thinking.String(), calls: calls, finish: finish, usage: usage}, err
}

func startCompatSSEHeaders(w http.ResponseWriter) http.Flusher {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	fl, _ := w.(http.Flusher)
	return fl
}

func (d *DaemonServer) executeChatCompat(w http.ResponseWriter, r *http.Request, primary AccountRef, backups []AccountRef, req GenerateRequest, clientStream bool) {
	id := "chatcmpl-" + generateHexToken(8)
	created := time.Now().Unix()
	if !clientStream {
		res, err := d.collectCompatNonStream(r, primary, backups, req)
		if err != nil {
			writeCompatError(w, false, statusFromCompatErr(err), err.Error())
			return
		}
		msg := map[string]any{"role": "assistant"}
		if res.text != "" || len(res.calls) == 0 {
			msg["content"] = res.text
		} else {
			msg["content"] = nil
		}
		if res.thinking != "" {
			msg["reasoning_content"] = res.thinking
		}
		if len(res.calls) > 0 {
			msg["tool_calls"] = formatChatToolCalls(res.calls, 0, false)
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"id": id, "object": "chat.completion", "created": created, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "message": msg, "finish_reason": mapOpenAIFinishReason(res.finish, len(res.calls) > 0)}},
			"usage":   openAIUsageObj(res.usage),
		})
		return
	}

	var fl http.Flusher
	headersSent, sentRole, sawTools, sentFinish := false, false, false, false
	tcIdx := 0
	var lastUsage UsageStats
	emitChunk := func(delta map[string]any, finishReason any) error {
		if !headersSent {
			fl = startCompatSSEHeaders(w)
			headersSent = true
		}
		if !sentRole {
			sentRole = true
			if err := writeSSEEvent(w, fl, "", map[string]any{
				"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant"}, "finish_reason": nil}},
			}); err != nil {
				return err
			}
		}
		return writeSSEEvent(w, fl, "", map[string]any{
			"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finishReason}},
		})
	}
	_, usage, err := d.pool.ExecuteStream(r.Context(), primary, backups, req, func(ch StreamChunk) error {
		if ch.Usage != nil {
			lastUsage = *ch.Usage
		}
		if ch.Thinking != "" {
			if wErr := emitChunk(map[string]any{"reasoning_content": ch.Thinking}, nil); wErr != nil {
				return wErr
			}
		}
		if ch.Text != "" {
			if wErr := emitChunk(map[string]any{"content": ch.Text}, nil); wErr != nil {
				return wErr
			}
		}
		if len(ch.ToolCalls) > 0 {
			sawTools = true
			tcs := formatChatToolCalls(ch.ToolCalls, tcIdx, true)
			tcIdx += len(ch.ToolCalls)
			if wErr := emitChunk(map[string]any{"tool_calls": tcs}, nil); wErr != nil {
				return wErr
			}
		}
		if ch.FinishReason != "" && !sentFinish {
			sentFinish = true
			if wErr := emitChunk(map[string]any{}, mapOpenAIFinishReason(ch.FinishReason, sawTools)); wErr != nil {
				return wErr
			}
		}
		return nil
	})
	if err != nil && !headersSent {
		writeCompatError(w, false, statusFromCompatErr(err), err.Error())
		return
	}
	if headersSent {
		if !sentFinish {
			_ = emitChunk(map[string]any{}, mapOpenAIFinishReason("STOP", sawTools))
		}
		if usage.InputTokens > 0 || usage.OutputTokens > 0 {
			lastUsage = usage
		}
		if lastUsage.InputTokens > 0 || lastUsage.OutputTokens > 0 {
			_ = writeSSEEvent(w, fl, "", map[string]any{
				"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
				"choices": []any{}, "usage": openAIUsageObj(lastUsage),
			})
		}
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if fl != nil {
			fl.Flush()
		}
	}
}

func formatChatToolCalls(calls []ContentPart, startIdx int, withIndex bool) []map[string]any {
	out := make([]map[string]any, 0, len(calls))
	for i, tc := range calls {
		args := tc.ArgsJSON
		if args == "" {
			args = "{}"
		}
		entry := map[string]any{"id": tc.ID, "type": "function", "function": map[string]any{"name": tc.Name, "arguments": args}}
		if withIndex {
			entry["index"] = startIdx + i
		}
		out = append(out, entry)
	}
	return out
}

func (d *DaemonServer) executeResponsesCompat(w http.ResponseWriter, r *http.Request, primary AccountRef, backups []AccountRef, req GenerateRequest, clientStream bool) {
	respID := "resp_" + generateHexToken(8)
	created := float64(time.Now().Unix())
	if !clientStream {
		res, err := d.collectCompatNonStream(r, primary, backups, req)
		if err != nil {
			writeCompatError(w, false, statusFromCompatErr(err), err.Error())
			return
		}
		status := "completed"
		if strings.EqualFold(res.finish, "MAX_TOKENS") {
			status = "incomplete"
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"id": respID, "object": "response", "created_at": created, "status": status, "model": req.Model,
			"output": buildResponsesOutput(res.thinking, res.text, res.calls), "usage": responsesUsageObj(res.usage),
		})
		return
	}

	var fl http.Flusher
	headersSent, msgItemStarted := false, false
	msgItemID, reasonItemID := "msg_"+generateHexToken(6), "rs_"+generateHexToken(6)
	msgOutIdx, nextOutIdx := 0, 0
	var aggText, aggThink strings.Builder
	var aggCalls []ContentPart
	var finish string
	var lastUsage UsageStats
	ensureHeaders := func() {
		if !headersSent {
			fl = startCompatSSEHeaders(w)
			headersSent = true
			_ = writeSSEEvent(w, fl, "response.created", map[string]any{
				"type":     "response.created",
				"response": map[string]any{"id": respID, "object": "response", "created_at": created, "status": "in_progress", "model": req.Model, "output": []any{}},
			})
		}
	}
	_, usage, err := d.pool.ExecuteStream(r.Context(), primary, backups, req, func(ch StreamChunk) error {
		if ch.Usage != nil {
			lastUsage = *ch.Usage
		}
		if ch.Thinking != "" {
			ensureHeaders()
			aggThink.WriteString(ch.Thinking)
			if wErr := writeSSEEvent(w, fl, "response.reasoning_summary_text.delta", map[string]any{
				"type": "response.reasoning_summary_text.delta", "item_id": reasonItemID, "output_index": 0, "summary_index": 0, "delta": ch.Thinking,
			}); wErr != nil {
				return wErr
			}
		}
		if ch.Text != "" {
			ensureHeaders()
			if !msgItemStarted {
				msgItemStarted = true
				msgOutIdx = nextOutIdx
				nextOutIdx++
				_ = writeSSEEvent(w, fl, "response.output_item.added", map[string]any{
					"type": "response.output_item.added", "output_index": msgOutIdx,
					"item": map[string]any{"id": msgItemID, "type": "message", "status": "in_progress", "role": "assistant", "content": []any{}},
				})
				_ = writeSSEEvent(w, fl, "response.content_part.added", map[string]any{
					"type": "response.content_part.added", "item_id": msgItemID, "output_index": msgOutIdx, "content_index": 0,
					"part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
				})
			}
			aggText.WriteString(ch.Text)
			if wErr := writeSSEEvent(w, fl, "response.output_text.delta", map[string]any{
				"type": "response.output_text.delta", "item_id": msgItemID, "output_index": msgOutIdx, "content_index": 0, "delta": ch.Text,
			}); wErr != nil {
				return wErr
			}
		}
		for _, tc := range ch.ToolCalls {
			ensureHeaders()
			aggCalls = append(aggCalls, tc)
			fcIdx := nextOutIdx
			nextOutIdx++
			fcID := "fc_" + generateHexToken(6)
			args := tc.ArgsJSON
			if args == "" {
				args = "{}"
			}
			_ = writeSSEEvent(w, fl, "response.output_item.added", map[string]any{
				"type": "response.output_item.added", "output_index": fcIdx,
				"item": map[string]any{"id": fcID, "type": "function_call", "status": "in_progress", "call_id": tc.ID, "name": tc.Name, "arguments": ""},
			})
			_ = writeSSEEvent(w, fl, "response.function_call_arguments.done", map[string]any{
				"type": "response.function_call_arguments.done", "item_id": fcID, "output_index": fcIdx, "arguments": args,
			})
			_ = writeSSEEvent(w, fl, "response.output_item.done", map[string]any{
				"type": "response.output_item.done", "output_index": fcIdx,
				"item": map[string]any{"id": fcID, "type": "function_call", "status": "completed", "call_id": tc.ID, "name": tc.Name, "arguments": args},
			})
		}
		if ch.FinishReason != "" {
			finish = ch.FinishReason
		}
		return nil
	})
	if err != nil && !headersSent {
		writeCompatError(w, false, statusFromCompatErr(err), err.Error())
		return
	}
	if headersSent {
		if msgItemStarted {
			_ = writeSSEEvent(w, fl, "response.output_text.done", map[string]any{
				"type": "response.output_text.done", "item_id": msgItemID, "output_index": msgOutIdx, "content_index": 0, "text": aggText.String(),
			})
			_ = writeSSEEvent(w, fl, "response.output_item.done", map[string]any{
				"type": "response.output_item.done", "output_index": msgOutIdx,
				"item": map[string]any{"id": msgItemID, "type": "message", "status": "completed", "role": "assistant", "content": []map[string]any{{"type": "output_text", "text": aggText.String(), "annotations": []any{}}}},
			})
		}
		if usage.InputTokens > 0 || usage.OutputTokens > 0 {
			lastUsage = usage
		}
		evName, status := "response.completed", "completed"
		if strings.EqualFold(finish, "MAX_TOKENS") {
			evName, status = "response.incomplete", "incomplete"
		}
		_ = writeSSEEvent(w, fl, evName, map[string]any{
			"type": evName,
			"response": map[string]any{
				"id": respID, "object": "response", "created_at": created, "status": status, "model": req.Model,
				"output": buildResponsesOutput(aggThink.String(), aggText.String(), aggCalls), "usage": responsesUsageObj(lastUsage),
			},
		})
	}
}

func (d *DaemonServer) executeAnthropicCompat(w http.ResponseWriter, r *http.Request, primary AccountRef, backups []AccountRef, req GenerateRequest, clientStream bool) {
	msgID := "msg_" + generateHexToken(8)
	if !clientStream {
		res, err := d.collectCompatNonStream(r, primary, backups, req)
		if err != nil {
			writeCompatError(w, true, statusFromCompatErr(err), err.Error())
			return
		}
		var content []map[string]any
		if res.thinking != "" {
			content = append(content, map[string]any{"type": "thinking", "thinking": res.thinking})
		}
		if res.text != "" || len(res.calls) == 0 {
			content = append(content, map[string]any{"type": "text", "text": res.text})
		}
		for _, tc := range res.calls {
			var inputObj any = map[string]any{}
			if tc.ArgsJSON != "" {
				_ = json.Unmarshal([]byte(tc.ArgsJSON), &inputObj)
			}
			content = append(content, map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": inputObj})
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"id": msgID, "type": "message", "role": "assistant", "model": req.Model, "content": content,
			"stop_reason": mapAnthropicCompatStopReason(res.finish, len(res.calls) > 0), "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": res.usage.InputTokens, "output_tokens": res.usage.OutputTokens, "cache_read_input_tokens": res.usage.CachedInputTokens},
		})
		return
	}

	var fl http.Flusher
	headersSent, sawTools := false, false
	openType, finish := "", ""
	blockIdx := -1
	var lastUsage UsageStats
	ensureHeaders := func() {
		if !headersSent {
			fl = startCompatSSEHeaders(w)
			headersSent = true
			_ = writeSSEEvent(w, fl, "message_start", map[string]any{
				"type": "message_start",
				"message": map[string]any{
					"id": msgID, "type": "message", "role": "assistant", "model": req.Model,
					"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
					"usage": map[string]any{"input_tokens": 0, "output_tokens": 0},
				},
			})
		}
	}
	closeOpenBlock := func() {
		if openType != "" {
			_ = writeSSEEvent(w, fl, "content_block_stop", anthropic.ContentBlockStopEvent{Index: int64(blockIdx), Type: constant.ContentBlockStop("content_block_stop")})
			openType = ""
		}
	}
	_, usage, err := d.pool.ExecuteStream(r.Context(), primary, backups, req, func(ch StreamChunk) error {
		if ch.Usage != nil {
			lastUsage = *ch.Usage
		}
		if ch.Thinking != "" {
			ensureHeaders()
			if openType != "thinking" {
				closeOpenBlock()
				blockIdx++
				openType = "thinking"
				_ = writeSSEEvent(w, fl, "content_block_start", map[string]any{"type": "content_block_start", "index": blockIdx, "content_block": map[string]any{"type": "thinking", "thinking": ""}})
			}
			if wErr := writeSSEEvent(w, fl, "content_block_delta", map[string]any{"type": "content_block_delta", "index": blockIdx, "delta": map[string]any{"type": "thinking_delta", "thinking": ch.Thinking}}); wErr != nil {
				return wErr
			}
		}
		if ch.Text != "" {
			ensureHeaders()
			if openType != "text" {
				closeOpenBlock()
				blockIdx++
				openType = "text"
				_ = writeSSEEvent(w, fl, "content_block_start", map[string]any{"type": "content_block_start", "index": blockIdx, "content_block": map[string]any{"type": "text", "text": ""}})
			}
			if wErr := writeSSEEvent(w, fl, "content_block_delta", map[string]any{"type": "content_block_delta", "index": blockIdx, "delta": map[string]any{"type": "text_delta", "text": ch.Text}}); wErr != nil {
				return wErr
			}
		}
		for _, tc := range ch.ToolCalls {
			ensureHeaders()
			closeOpenBlock()
			sawTools = true
			blockIdx++
			_ = writeSSEEvent(w, fl, "content_block_start", map[string]any{
				"type": "content_block_start", "index": blockIdx,
				"content_block": map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": map[string]any{}},
			})
			if tc.ArgsJSON != "" {
				_ = writeSSEEvent(w, fl, "content_block_delta", map[string]any{
					"type": "content_block_delta", "index": blockIdx,
					"delta": map[string]any{"type": "input_json_delta", "partial_json": tc.ArgsJSON},
				})
			}
			_ = writeSSEEvent(w, fl, "content_block_stop", anthropic.ContentBlockStopEvent{Index: int64(blockIdx), Type: constant.ContentBlockStop("content_block_stop")})
		}
		if ch.FinishReason != "" {
			finish = ch.FinishReason
		}
		return nil
	})
	if err != nil && !headersSent {
		writeCompatError(w, true, statusFromCompatErr(err), err.Error())
		return
	}
	if headersSent {
		closeOpenBlock()
		if usage.InputTokens > 0 || usage.OutputTokens > 0 {
			lastUsage = usage
		}
		_ = writeSSEEvent(w, fl, "message_delta", map[string]any{
			"type":  "message_delta",
			"delta": map[string]any{"stop_reason": mapAnthropicCompatStopReason(finish, sawTools), "stop_sequence": nil},
			"usage": map[string]any{"input_tokens": lastUsage.InputTokens, "output_tokens": lastUsage.OutputTokens, "cache_read_input_tokens": lastUsage.CachedInputTokens},
		})
		_ = writeSSEEvent(w, fl, "message_stop", anthropic.MessageStopEvent{Type: constant.MessageStop("message_stop")})
	}
}

func writeJSONDaemon(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
