package gateway

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
)

var (
	reDSMLBlock  = regexp.MustCompile(`(?s)<[|｜]DSML[|｜]function_calls>(.*?)</[|｜]DSML[|｜]function_calls>`)
	reDSMLInvoke = regexp.MustCompile(`(?s)<[|｜]DSML[|｜]invoke\s+name="([^"]+)"[^>]*>(.*?)</[|｜]DSML[|｜]invoke>`)
	reDSMLParam  = regexp.MustCompile(`(?s)<[|｜]DSML[|｜]parameter\s+name="([^"]+)"[^>]*>(.*?)</[|｜]DSML[|｜]parameter>`)
)

const (
	dsmlOpenFull  = "<｜DSML｜function_calls>"
	dsmlOpenASCII = "<|DSML|function_calls>"
	maxDSMLBuf    = 256 * 1024
)

func parseDSMLToolCallsKeepWS(text string) ([]ContentPart, string) {
	if !strings.Contains(text, "DSML") {
		return nil, text
	}
	var calls []ContentPart
	cleaned := reDSMLBlock.ReplaceAllStringFunc(text, func(block string) string {
		invokes := reDSMLInvoke.FindAllStringSubmatch(block, -1)
		for _, inv := range invokes {
			name := strings.TrimSpace(inv[1])
			if name == "" {
				continue
			}
			args := map[string]any{}
			for _, pm := range reDSMLParam.FindAllStringSubmatch(inv[2], -1) {
				k := strings.TrimSpace(pm[1])
				v := strings.TrimSpace(pm[2])
				if k == "" {
					continue
				}
				var parsed any
				if json.Unmarshal([]byte(v), &parsed) == nil {
					args[k] = parsed
				} else {
					args[k] = v
				}
			}
			rawArgs, _ := json.Marshal(args)
			h := sha256.Sum256([]byte(name + ":" + string(rawArgs)))
			calls = append(calls, ContentPart{
				Type:     "tool_use",
				ID:       "call_dsml_" + hex.EncodeToString(h[:6]),
				Name:     name,
				ArgsJSON: string(rawArgs),
			})
		}
		return ""
	})
	return calls, cleaned
}

func parseDSMLToolCalls(text string) ([]ContentPart, string) {
	calls, cleaned := parseDSMLToolCallsKeepWS(text)
	return calls, strings.TrimSpace(cleaned)
}

type dsmlStreamBuffer struct {
	buf strings.Builder
}

func (b *dsmlStreamBuffer) Feed(delta string) (string, []ContentPart) {
	if delta == "" && b.buf.Len() == 0 {
		return "", nil
	}
	b.buf.WriteString(delta)
	s := b.buf.String()
	calls, cleaned := parseDSMLToolCallsKeepWS(s)

	openIdx := -1
	if i := strings.Index(cleaned, dsmlOpenFull); i >= 0 {
		openIdx = i
	}
	if i := strings.Index(cleaned, dsmlOpenASCII); i >= 0 && (openIdx < 0 || i < openIdx) {
		openIdx = i
	}
	if openIdx >= 0 {
		if len(cleaned)-openIdx <= maxDSMLBuf {
			b.buf.Reset()
			b.buf.WriteString(cleaned[openIdx:])
			return cleaned[:openIdx], calls
		}
	}

	if lastLT := strings.LastIndexByte(cleaned, '<'); lastLT >= 0 {
		tail := cleaned[lastLT:]
		if len(tail) < len(dsmlOpenFull) && (strings.HasPrefix(dsmlOpenFull, tail) || strings.HasPrefix(dsmlOpenASCII, tail)) {
			b.buf.Reset()
			b.buf.WriteString(tail)
			return cleaned[:lastLT], calls
		}
	}

	b.buf.Reset()
	return cleaned, calls
}

func (b *dsmlStreamBuffer) Flush() (string, []ContentPart) {
	if b.buf.Len() == 0 {
		return "", nil
	}
	s := b.buf.String()
	b.buf.Reset()
	calls, cleaned := parseDSMLToolCallsKeepWS(s)
	return cleaned, calls
}

func applyPresetHeaders(req *http.Request, endpoint string, acct AccountRef) {
	low := strings.ToLower(endpoint)
	switch {
	case strings.Contains(low, "openrouter.ai"):
		if req.Header.Get("HTTP-Referer") == "" {
			req.Header.Set("HTTP-Referer", "https://antigravity.dev")
		}
		if req.Header.Get("X-Title") == "" {
			req.Header.Set("X-Title", "Antigravity")
		}
	case strings.Contains(low, "integrate.api.nvidia.com") || strings.Contains(low, "deepseek.com"):
		if req.Header.Get("Accept") == "" {
			req.Header.Set("Accept", "text/event-stream")
		}
	}
	if org, ok := acct.CustomHeaders["OpenAI-Organization"]; ok && org != "" {
		req.Header.Set("OpenAI-Organization", org)
	}
}
