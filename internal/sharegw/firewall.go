// Package sharegw implements fail-closed LAN chat sharing, IP rate limiting, WebSocket stream filtering, and Protobuf path firewalls.
package sharegw

import (
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"google.golang.org/protobuf/encoding/protowire"
)

var (
	reSensitivePath = regexp.MustCompile(`(?i)(^|[\s"'=:,;(|&])(/(?:etc|proc|sys|root|var/run|run/secrets|dev|home|users)(?:/|$)|~[/\\]|\.[/\\]|\.\.[/\\]|[a-z]:[/\\]|/\.gemini/|/\.gemide/|/\.config/antigravity|/\.codex/|/\.ssh/|/\.aws/|\.model-credentials-key|secrets\.json)`)
	reJSONUnicode   = regexp.MustCompile(`\\u([0-9a-fA-F]{4})`)
	reConvUUID      = regexp.MustCompile(`\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b`)
)

// ExtractProtobufStrings walks binary protobuf payloads with protowire and extracts all readable string slices
// across wire-type-2 fields (including nested submessages), eliminating varint length-prefix regex bypasses.
func ExtractProtobufStrings(raw []byte, maxDepth int) []string {
	var out []string
	walkProtoStrings(raw, maxDepth, &out)
	return out
}

func walkProtoStrings(b []byte, depth int, out *[]string) {
	if depth <= 0 || len(b) == 0 {
		return
	}
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return
		}
		b = b[n:]
		if typ == protowire.BytesType {
			val, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return
			}
			b = b[m:]
			if len(val) > 0 {
				*out = append(*out, string(val))
				walkProtoStrings(val, depth-1, out)
			}
		} else {
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return
			}
			b = b[m:]
		}
	}
}

func decodeJSONUnicodeEscapes(s string) string {
	if !strings.Contains(s, `\u`) {
		return s
	}
	runes := []rune(reJSONUnicode.ReplaceAllStringFunc(s, func(match string) string {
		code, err := strconv.ParseUint(match[2:], 16, 16)
		if err != nil {
			return match
		}
		return string(rune(code))
	}))
	// Clean any surrogate pairs that decoded linearly.
	for i := 0; i < len(runes)-1; i++ {
		if utf16.IsSurrogate(runes[i]) && utf16.IsSurrogate(runes[i+1]) {
			r := utf16.DecodeRune(runes[i], runes[i+1])
			runes[i] = r
			runes = append(runes[:i+1], runes[i+2:]...)
		}
	}
	return string(runes)
}

func tokenizePathCandidates(s string) []string {
	dec := s
	for i := 0; i < 2; i++ {
		if u, err := url.PathUnescape(dec); err == nil && u != dec {
			dec = u
		}
		dec = decodeJSONUnicodeEscapes(dec)
	}
	dec = strings.ReplaceAll(dec, `\`, "/")
	// Split across whitespace, quotes, equals, colons (outside drive), semicolons, pipes, ampersands, parens.
	fields := strings.FieldsFunc(dec, func(r rune) bool {
		switch r {
		case ' ', '\t', '\r', '\n', '"', '\'', '`', ';', '|', '&', '(', ')', ',', '<', '>':
			return true
		default:
			return false
		}
	})
	out := make([]string, 0, len(fields)+1)
	out = append(out, dec)
	for _, f := range fields {
		t := strings.TrimSpace(f)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

// HasSensitiveHostPath checks raw text or binary Protobuf payloads against host filesystem traversal
// and secret files (~/.ssh, ~/.config/antigravity, ~/.gemini/antigravity, ~/.codex, /etc, .. escapes).
func HasSensitiveHostPath(raw []byte, allowFiles bool, allowedConvID string) bool {
	if len(raw) == 0 {
		return false
	}
	texts := []string{string(raw)}
	for _, ps := range ExtractProtobufStrings(raw, 4) {
		texts = append(texts, ps)
	}
	for _, txt := range texts {
		for _, tok := range tokenizePathCandidates(txt) {
			if strings.Contains(tok, "..") {
				return true
			}
			norm := path.Clean(tok)
			if allowFiles && allowedConvID != "" {
				// Allow read access ONLY strictly inside the authorized conversation's brain directory.
				allowedMarker := "/.gemini/antigravity/brain/" + allowedConvID
				if strings.Contains(norm, allowedMarker) && !strings.Contains(norm, "..") {
					continue
				}
			}
			if reSensitivePath.MatchString(tok) || reSensitivePath.MatchString(norm) {
				return true
			}
		}
	}
	return false
}

// ReferencesForeignConversation reports whether raw contains a conversation UUID distinct from allowedConvID.
func ReferencesForeignConversation(raw []byte, allowedConvID string) bool {
	if allowedConvID == "" || len(raw) == 0 {
		return false
	}
	for _, m := range reConvUUID.FindAllString(string(raw), -1) {
		if !strings.EqualFold(m, allowedConvID) {
			return true
		}
	}
	for _, ps := range ExtractProtobufStrings(raw, 4) {
		for _, m := range reConvUUID.FindAllString(ps, -1) {
			if !strings.EqualFold(m, allowedConvID) {
				return true
			}
		}
	}
	return false
}
