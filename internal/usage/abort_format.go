package usage

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

const maxAbortReasonLen = 160

var (
	reAbortHTMLTitle  = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reAbortHTMLTags   = regexp.MustCompile(`(?s)<[^>]+>`)
	reAbortSpaces     = regexp.MustCompile(`\s+`)
	reAbortJSONMsg    = regexp.MustCompile(`"message"\s*:\s*"((?:[^"\\]|\\.)*)"`)
	reAbortJSONCode   = regexp.MustCompile(`"code"\s*:\s*(\d{3})`)
	reAbortJSONStatus = regexp.MustCompile(`"status"\s*:\s*"([A-Z0-9_]+)"`)
	reAbortJSONReason = regexp.MustCompile(`"reason"\s*:\s*"([A-Z0-9_]+)"`)
	reAbortJSONErrStr = regexp.MustCompile(`"error"\s*:\s*"((?:[^"\\]|\\.)*)"`)
	reAbortJSONDetail = regexp.MustCompile(`"detail"\s*:\s*"((?:[^"\\]|\\.)*)"`)
	reAbortSnakeCode  = regexp.MustCompile(`^[a-z][a-z0-9_]{2,64}$`)
)

// FormatAbortReason turns raw upstream error text (including truncated JSON or HTML)
// into a concise single-line human-readable message suitable for telemetry logs and UI popovers.
// Short internal snake_case reason codes (e.g. thinking_stall_watchdog) are preserved verbatim.
func FormatAbortReason(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if reAbortSnakeCode.MatchString(s) {
		return s
	}
	return FormatHTTPAbortReason(0, []byte(s))
}

// FormatHTTPAbortReason formats an HTTP status and raw response body into a clean, single-line summary.
func FormatHTTPAbortReason(status int, body []byte) string {
	raw := strings.TrimSpace(string(body))
	if raw == "" {
		if status > 0 {
			return fmt.Sprintf("HTTP %d", status)
		}
		return ""
	}
	if status == 0 && reAbortSnakeCode.MatchString(raw) {
		return raw
	}

	extracted, parsedCode := extractStructuredError(raw)
	if status == 0 && parsedCode >= 100 && parsedCode <= 599 {
		status = parsedCode
	}
	if extracted == "" {
		extracted = stripHTMLAndNormalize(raw)
	}
	extracted = collapseSpaces(extracted)
	if extracted == "" {
		if status > 0 {
			return fmt.Sprintf("HTTP %d", status)
		}
		return ""
	}

	if status > 0 {
		prefix := fmt.Sprintf("HTTP %d", status)
		low := strings.ToLower(extracted)
		if !strings.HasPrefix(low, strings.ToLower(prefix)) && !strings.HasPrefix(low, fmt.Sprintf("error %d", status)) {
			extracted = prefix + ": " + extracted
		}
	}
	return truncateClean(extracted, maxAbortReasonLen)
}

func extractStructuredError(raw string) (string, int) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") && !strings.Contains(trimmed, `"error"`) && !strings.Contains(trimmed, `"message"`) {
		return "", 0
	}

	var doc map[string]any
	if err := json.Unmarshal([]byte(trimmed), &doc); err == nil && doc != nil {
		if msg, code := extractErrorFromMap(doc); msg != "" {
			return msg, code
		}
	}

	// Fallback for truncated JSON payloads (e.g. legacy 400-char slices stored in router_timings.jsonl).
	code := 0
	if m := reAbortJSONCode.FindStringSubmatch(trimmed); len(m) == 2 {
		if n, err := strconv.Atoi(m[1]); err == nil {
			code = n
		}
	}
	if m := reAbortJSONMsg.FindStringSubmatch(trimmed); len(m) == 2 {
		if msg := unescapeJSONString(m[1]); msg != "" {
			return msg, code
		}
	}
	if m := reAbortJSONErrStr.FindStringSubmatch(trimmed); len(m) == 2 {
		if msg := unescapeJSONString(m[1]); msg != "" {
			return msg, code
		}
	}
	if m := reAbortJSONDetail.FindStringSubmatch(trimmed); len(m) == 2 {
		if msg := unescapeJSONString(m[1]); msg != "" {
			return msg, code
		}
	}
	if m := reAbortJSONReason.FindStringSubmatch(trimmed); len(m) == 2 {
		return m[1], code
	}
	if m := reAbortJSONStatus.FindStringSubmatch(trimmed); len(m) == 2 {
		return m[1], code
	}
	return "", code
}

func extractErrorFromMap(doc map[string]any) (string, int) {
	code := intFromAny(doc["code"])
	if errObj, ok := doc["error"].(map[string]any); ok {
		if c := intFromAny(errObj["code"]); c > 0 {
			code = c
		}
		if msg := stringFromAny(errObj["message"]); msg != "" {
			return msg, code
		}
		if st := stringFromAny(errObj["status"]); st != "" {
			return st, code
		}
		if typ := stringFromAny(errObj["type"]); typ != "" {
			return typ, code
		}
	}
	if errStr := stringFromAny(doc["error"]); errStr != "" {
		if desc := stringFromAny(doc["error_description"]); desc != "" {
			return errStr + ": " + desc, code
		}
		return errStr, code
	}
	if msg := stringFromAny(doc["message"]); msg != "" {
		return msg, code
	}
	if det := stringFromAny(doc["detail"]); det != "" {
		return det, code
	}
	return "", code
}

func intFromAny(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(x))
		return n
	default:
		return 0
	}
}

func stringFromAny(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func unescapeJSONString(escaped string) string {
	var out string
	if err := json.Unmarshal([]byte(`"`+escaped+`"`), &out); err == nil {
		return strings.TrimSpace(out)
	}
	return strings.TrimSpace(strings.ReplaceAll(escaped, `\"`, `"`))
}

func stripHTMLAndNormalize(raw string) string {
	low := strings.ToLower(raw)
	if strings.Contains(low, "<html") || strings.Contains(low, "<!doctype") || strings.Contains(low, "<title") {
		if m := reAbortHTMLTitle.FindStringSubmatch(raw); len(m) == 2 {
			title := strings.TrimSpace(reAbortHTMLTags.ReplaceAllString(m[1], " "))
			title = strings.TrimRight(title, "!1")
			if title != "" {
				return title
			}
		}
		return strings.TrimSpace(reAbortHTMLTags.ReplaceAllString(raw, " "))
	}
	return raw
}

func collapseSpaces(s string) string {
	return strings.TrimSpace(reAbortSpaces.ReplaceAllString(s, " "))
}

func truncateClean(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	cut := s[:maxLen-3]
	if sp := strings.LastIndexByte(cut, ' '); sp >= maxLen/2 {
		cut = cut[:sp]
	}
	return strings.TrimRight(cut, " ,;:-") + "..."
}
