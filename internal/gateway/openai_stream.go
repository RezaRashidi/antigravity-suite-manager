package gateway

import (
	"fmt"
	"sort"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

type pendingToolCall struct {
	part ContentPart
	args strings.Builder
}

func translateOpenAIChunk(evName string, obj map[string]any, usage *UsageStats) StreamChunk {
	return translateOpenAIChunkWithState(evName, obj, usage, nil)
}

func translateOpenAIChunkWithState(evName string, obj map[string]any, usage *UsageStats, pendingCalls map[string]*pendingToolCall) StreamChunk {
	return translateOpenAIChunkWithDSML(evName, obj, usage, pendingCalls, nil)
}

func flushPendingToolCalls(pendingCalls map[string]*pendingToolCall) []ContentPart {
	if len(pendingCalls) == 0 {
		return nil
	}
	keys := make([]string, 0, len(pendingCalls))
	for k := range pendingCalls {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]ContentPart, 0, len(keys))
	for _, k := range keys {
		pc := pendingCalls[k]
		if pc != nil && pc.part.Name != "" {
			pc.part.ArgsJSON = pc.args.String()
			out = append(out, pc.part)
		}
		delete(pendingCalls, k)
	}
	return out
}

func translateOpenAIChunkWithDSML(evName string, obj map[string]any, usage *UsageStats, pendingCalls map[string]*pendingToolCall, dsmlBuf *dsmlStreamBuffer) StreamChunk {
	var out StreamChunk
	tStr, _ := obj["type"].(string)
	if tStr == "" {
		tStr = evName
	}
	if tStr == "[DONE]" {
		if dsmlBuf != nil {
			remTxt, remCalls := dsmlBuf.Flush()
			out.Text += remTxt
			out.ToolCalls = append(out.ToolCalls, remCalls...)
		}
		if flushed := flushPendingToolCalls(pendingCalls); len(flushed) > 0 {
			out.ToolCalls = append(out.ToolCalls, flushed...)
			out.FinishReason = "TOOL_CALLS"
		}
		return out
	}
	switch tStr {
	case "response.output_text.delta":
		out.Text, _ = obj["delta"].(string)
		return out
	case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
		out.Thinking, _ = obj["delta"].(string)
		return out
	case "response.reasoning_summary_part.added":
		if part, ok := obj["part"].(map[string]any); ok {
			out.Thinking, _ = part["text"].(string)
		}
		return out
	case "response.output_item.added":
		if item, ok := obj["item"].(map[string]any); ok && pendingCalls != nil {
			if it, _ := item["type"].(string); it == "function_call" {
				iid, _ := item["id"].(string)
				if iid == "" {
					iid = fmt.Sprintf("out_%v", obj["output_index"])
				}
				cid, _ := item["call_id"].(string)
				if cid == "" {
					cid = iid
				}
				name, _ := item["name"].(string)
				if iid != "" {
					pendingCalls[iid] = &pendingToolCall{part: ContentPart{Type: "tool_use", ID: cid, Name: name}}
				}
			}
		}
		return out
	case "response.function_call_arguments.delta", "response.function_call_arguments.done":
		iid, _ := obj["item_id"].(string)
		if iid == "" {
			iid = fmt.Sprintf("out_%v", obj["output_index"])
		}
		if iid != "" && pendingCalls != nil {
			if pc := pendingCalls[iid]; pc != nil {
				if tStr == "response.function_call_arguments.done" {
					if a, _ := obj["arguments"].(string); a != "" {
						pc.args.Reset()
						pc.args.WriteString(a)
					}
				} else {
					d, _ := obj["delta"].(string)
					pc.args.WriteString(d)
				}
			}
		}
		return out
	case "response.output_item.done":
		if item, ok := obj["item"].(map[string]any); ok {
			if it, _ := item["type"].(string); it == "function_call" {
				iid, _ := item["id"].(string)
				if iid == "" {
					iid = fmt.Sprintf("out_%v", obj["output_index"])
				}
				cid, _ := item["call_id"].(string)
				name, _ := item["name"].(string)
				args, _ := item["arguments"].(string)
				if pendingCalls != nil {
					if pc := pendingCalls[iid]; pc != nil {
						if name == "" {
							name = pc.part.Name
						}
						if cid == "" {
							cid = pc.part.ID
						}
						if args == "" {
							args = pc.args.String()
						}
						delete(pendingCalls, iid)
					}
				}
				if cid == "" {
					cid = iid
				}
				out.ToolCalls = append(out.ToolCalls, ContentPart{Type: "tool_use", ID: cid, Name: name, ArgsJSON: args})
			}
		}
		return out
	case "response.completed", "response.incomplete":
		if respObj, ok := obj["response"].(map[string]any); ok {
			if u, ok := respObj["usage"].(map[string]any); ok {
				usage.InputTokens = intFromMap(u, "input_tokens")
				usage.OutputTokens = intFromMap(u, "output_tokens")
				if det, ok := u["input_tokens_details"].(map[string]any); ok {
					usage.CachedInputTokens = intFromMap(det, "cached_tokens")
				}
				if oDet, ok := u["output_tokens_details"].(map[string]any); ok {
					usage.ThinkingOutputToken = intFromMap(oDet, "reasoning_tokens")
				}
				out.Usage = &UsageStats{
					InputTokens:         usage.InputTokens,
					OutputTokens:        usage.OutputTokens,
					CachedInputTokens:   usage.CachedInputTokens,
					ThinkingOutputToken: usage.ThinkingOutputToken,
				}
			}
		}
		out.FinishReason = "STOP"
		if tStr == "response.incomplete" {
			out.FinishReason = "MAX_TOKENS"
		}
		return out
	case "response.failed":
		msg := "codex response failed"
		if respObj, ok := obj["response"].(map[string]any); ok {
			if eObj, ok := respObj["error"].(map[string]any); ok {
				if m, _ := eObj["message"].(string); m != "" {
					msg = m
				}
			}
		}
		out.Text = "[Upstream Error] " + redact.Text(msg)
		out.FinishReason = "STOP"
		return out
	}
	if choices, ok := obj["choices"].([]any); ok && len(choices) > 0 {
		if c0, ok := choices[0].(map[string]any); ok {
			if delta, ok := c0["delta"].(map[string]any); ok {
				txt, _ := delta["content"].(string)
				if dsmlBuf != nil {
					emitTxt, dsmlCalls := dsmlBuf.Feed(txt)
					if len(dsmlCalls) > 0 {
						out.ToolCalls = append(out.ToolCalls, dsmlCalls...)
					}
					out.Text = emitTxt
				} else {
					if dsmlCalls, cleaned := parseDSMLToolCalls(txt); len(dsmlCalls) > 0 {
						out.ToolCalls = append(out.ToolCalls, dsmlCalls...)
						txt = cleaned
					}
					out.Text = txt
				}
				if rc, ok := delta["reasoning_content"].(string); ok && rc != "" {
					out.Thinking = rc
				} else if rText, ok := delta["reasoning"].(string); ok && rText != "" {
					out.Thinking = rText
				}
				if tcs, ok := delta["tool_calls"].([]any); ok && pendingCalls != nil {
					for _, rawTc := range tcs {
						tcMap, _ := rawTc.(map[string]any)
						idxStr := fmt.Sprintf("idx_%v", tcMap["index"])
						pc := pendingCalls[idxStr]
						if pc == nil {
							pc = &pendingToolCall{part: ContentPart{Type: "tool_use"}}
							pendingCalls[idxStr] = pc
						}
						if id, _ := tcMap["id"].(string); id != "" {
							pc.part.ID = id
						}
						if fn, ok := tcMap["function"].(map[string]any); ok {
							if n, _ := fn["name"].(string); n != "" {
								pc.part.Name = n
							}
							if a, _ := fn["arguments"].(string); a != "" {
								pc.args.WriteString(a)
							}
						}
					}
				}
			}
			if fr, ok := c0["finish_reason"].(string); ok && fr != "" {
				if dsmlBuf != nil {
					remTxt, remCalls := dsmlBuf.Flush()
					if remTxt != "" {
						out.Text += remTxt
					}
					if len(remCalls) > 0 {
						out.ToolCalls = append(out.ToolCalls, remCalls...)
					}
				}
				if flushed := flushPendingToolCalls(pendingCalls); len(flushed) > 0 {
					out.ToolCalls = append(out.ToolCalls, flushed...)
				}
				if strings.EqualFold(fr, "length") {
					out.FinishReason = "MAX_TOKENS"
				} else {
					out.FinishReason = strings.ToUpper(fr)
				}
			}
		}
	}
	if u, ok := obj["usage"].(map[string]any); ok {
		usage.InputTokens = intFromMap(u, "prompt_tokens")
		usage.OutputTokens = intFromMap(u, "completion_tokens")
		if det, ok := u["prompt_tokens_details"].(map[string]any); ok {
			usage.CachedInputTokens = intFromMap(det, "cached_tokens")
		}
		out.Usage = &UsageStats{
			InputTokens:       usage.InputTokens,
			OutputTokens:      usage.OutputTokens,
			CachedInputTokens: usage.CachedInputTokens,
		}
	}
	return out
}

func intFromMap(m map[string]any, key string) int {
	if v, ok := m[key].(float64); ok {
		return int(v)
	}
	return 0
}
