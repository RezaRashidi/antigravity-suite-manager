// Package sharegw implements fail-closed LAN chat sharing, IP rate limiting, WebSocket stream filtering, and Protobuf path firewalls.
package sharegw

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"google.golang.org/protobuf/encoding/protowire"
)

var (
	reSensitivePath = regexp.MustCompile(`(?i)(?:^|[\s"'=:,;(|&])(/(?:etc|proc|sys|root|var/run|run/secrets|dev|home|users)(?:/|$)|~[/\\]|\.[/\\]|\.\.[/\\]|[a-z]:[/\\]|/\.gemini/|/\.gemide/|/\.config/antigravity|/\.codex(?:/|$)|/\.ssh(?:/|$)|/\.aws(?:/|$)|/\.gnupg(?:/|$)|/\.kube(?:/|$)|/\.docker(?:/|$)|/\.pki(?:/|$))|(?i)(?:^|[^a-z0-9_.-])(?:\.config/antigravity(?:[/\\]accounts)?|antigravity/(?:local storage|cookies|login data|local state|user/globalstorage)|accounts/[^\s"'` + "`" + `]+\.json|\.gemini/(?:antigravity/)?(?:mcp_config|custom_models)\.json|(?:mcp_config|custom_models)\.json|\.codex/auth\.json|jetski-standalone-oauth-token|conversation_summaries\.db|state\.vscdb|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.pki|\.password-store|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.bash_history|\.zsh_history|id_rsa|id_ed25519|\.model-credentials-key|secrets\.json|antigravity_accounts|refresh_token|/etc/(?:shadow|gshadow|sudoers|passwd)|/proc/(?:self|\d+)/(?:environ|cmdline|fd))(?:[^a-z0-9_.-]|$)`)
	reBrainRef      = regexp.MustCompile(`(?i)\.gemini/antigravity/(?:brain|conversations|annotations)(?:/([^/\s"'` + "`" + `;=,:()|&<>]+))?`)
	reJSONU         = regexp.MustCompile(`\\u([0-9a-fA-F]{4})`)
	reConvUUID      = regexp.MustCompile(`\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b`)
)

// ExtractProtobufStrings walks raw binary Protobuf AND 5-byte Connect/gRPC-Web envelopes
// (`[flags(1), length(4 BE), payload...]`), extracting all readable string slices up to maxDepth.
func ExtractProtobufStrings(raw []byte, maxDepth int) []string {
	var out []string
	walkProtoStrings(raw, maxDepth, &out, 512)
	if len(raw) >= 5 && (raw[0] == 0 || raw[0] == 1) {
		frameLen := int(binary.BigEndian.Uint32(raw[1:5]))
		if frameLen > 0 && 5+frameLen <= len(raw) {
			walkProtoStrings(raw[5:5+frameLen], maxDepth, &out, 512)
		}
	}
	return out
}

func walkProtoStrings(b []byte, depth int, out *[]string, limit int) {
	if depth <= 0 || len(b) == 0 || len(*out) >= limit {
		return
	}
	for len(b) > 0 && len(*out) < limit {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 || num <= 0 {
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
				walkProtoStrings(val, depth-1, out, limit)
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
	runes := []rune(reJSONU.ReplaceAllStringFunc(s, func(match string) string {
		code, err := strconv.ParseUint(match[2:], 16, 16)
		if err != nil {
			return match
		}
		return string(rune(code))
	}))
	for i := 0; i < len(runes)-1; i++ {
		if utf16.IsSurrogate(runes[i]) && utf16.IsSurrogate(runes[i+1]) {
			r := utf16.DecodeRune(runes[i], runes[i+1])
			runes[i] = r
			runes = append(runes[:i+1], runes[i+2:]...)
		}
	}
	return string(runes)
}

func safePercentDecode(s string, passes int) string {
	out := s
	for p := 0; p < passes; p++ {
		next := unescapePercentPartial(decodeJSONUnicodeEscapes(out))
		if next == out {
			break
		}
		out = next
	}
	return out
}

func unescapePercentPartial(s string) string {
	if !strings.ContainsRune(s, '%') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			if hi, ok1 := fromHex(s[i+1]); ok1 {
				if lo, ok2 := fromHex(s[i+2]); ok2 {
					b.WriteByte((hi << 4) | lo)
					i += 2
					continue
				}
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func fromHex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

func extractPrintableRuns(raw string, out *[]string) {
	var cur strings.Builder
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if (c >= 0x20 && c != 0x7f) || c >= 0x80 {
			cur.WriteByte(c)
		} else if cur.Len() >= 3 {
			if t := strings.TrimSpace(cur.String()); len(t) >= 3 {
				*out = append(*out, t)
			}
			cur.Reset()
		} else {
			cur.Reset()
		}
	}
	if cur.Len() >= 3 {
		if t := strings.TrimSpace(cur.String()); len(t) >= 3 {
			*out = append(*out, t)
		}
	}
}

func tokenizePathCandidates(s string) []string {
	dec := safePercentDecode(s, 3)
	pre := strings.ReplaceAll(dec, `\`, "/")
	for strings.Contains(pre, "//") {
		pre = strings.ReplaceAll(pre, "//", "/")
	}
	fields := strings.FieldsFunc(dec, func(r rune) bool {
		switch r {
		case ' ', '\t', '\r', '\n', '"', '\'', '`', ';', '=', ',', ':', '(', ')', '|', '&', '<', '>', '?', '#', '[', ']', '{', '}':
			return true
		default:
			return false
		}
	})
	seen := map[string]bool{}
	out := make([]string, 0, len(fields)*2+2)
	add := func(v string) {
		v = strings.TrimSpace(v)
		if v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	add(pre)
	add(path.Clean(pre))
	for _, f := range fields {
		tok := safePercentDecode(f, 2)
		tok = strings.ReplaceAll(tok, `\`, "/")
		add(tok)
		if strings.Contains(tok, "..") {
			add(path.Clean(tok))
		}
	}
	return out
}

func collectJSONStrings(v any, out *[]string, depth int) {
	if depth > 8 || len(*out) >= 512 {
		return
	}
	switch x := v.(type) {
	case string:
		*out = append(*out, x)
	case []any:
		for _, item := range x {
			collectJSONStrings(item, out, depth+1)
		}
	case map[string]any:
		for _, val := range x {
			collectJSONStrings(val, out, depth+1)
		}
	}
}

func getSubagentIDs(allowedConvID string) map[string]bool {
	out := map[string]bool{}
	if allowedConvID == "" || strings.ContainsAny(allowedConvID, `/\..`) {
		return out
	}
	subDir := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "brain", allowedConvID, ".system_generated", "subagents")
	ents, err := os.ReadDir(subDir)
	if err != nil {
		return out
	}
	for _, ent := range ents {
		name := ent.Name()
		if reConvUUID.MatchString(name) {
			out[strings.ToLower(strings.TrimSuffix(name, filepath.Ext(name)))] = true
		}
	}
	return out
}

func hasAllowedConvBrainPath(norm, allowedLow string, subIDs map[string]bool) bool {
	if allowedLow == "" || strings.Contains(norm, "..") {
		return false
	}
	for _, sub := range append([]string{allowedLow}, mapKeys(subIDs)...) {
		needle := "/.gemini/antigravity/brain/" + sub
		idx := strings.Index(strings.ToLower(norm), needle)
		if idx >= 0 {
			rest := norm[idx+len(needle):]
			if rest == "" || strings.HasPrefix(rest, "/") {
				return true
			}
		}
	}
	return false
}

func mapKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// HasSensitiveHostPath checks raw text or binary Protobuf payloads against host filesystem traversal
// and secret files (~/.ssh, ~/.config/antigravity, ~/.gemini/antigravity, ~/.codex, /etc, .. escapes).
func HasSensitiveHostPath(raw []byte, allowFiles bool, allowedConvID string) bool {
	if len(raw) == 0 {
		return false
	}
	rawStr := string(raw)
	candidates := []string{rawStr}
	var parsed any
	if json.Unmarshal(raw, &parsed) == nil {
		collectJSONStrings(parsed, &candidates, 0)
	}
	candidates = append(candidates, ExtractProtobufStrings(raw, 6)...)
	extractPrintableRuns(rawStr, &candidates)

	allowedLow := strings.ToLower(strings.TrimSpace(allowedConvID))
	subIDs := getSubagentIDs(allowedLow)

	for _, c := range candidates {
		for _, tok := range tokenizePathCandidates(c) {
			if strings.Contains(tok, "..") {
				return true
			}
			norm := path.Clean(tok)
			if allowFiles && allowedLow != "" && hasAllowedConvBrainPath(norm, allowedLow, subIDs) {
				continue
			}
			if matches := reBrainRef.FindAllStringSubmatch(norm, -1); len(matches) > 0 {
				for _, m := range matches {
					seg := strings.ToLower(strings.TrimSpace(m[1]))
					if seg == "" {
						return true // root dir listing blocked
					}
					segClean := strings.TrimSuffix(seg, ".pb")
					if segClean != allowedLow && !subIDs[segClean] {
						return true
					}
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
	allowedLow := strings.ToLower(strings.TrimSpace(allowedConvID))
	subIDs := getSubagentIDs(allowedLow)
	check := func(s string) bool {
		for _, m := range reConvUUID.FindAllString(s, -1) {
			low := strings.ToLower(m)
			if low != allowedLow && !subIDs[low] {
				return true
			}
		}
		return false
	}
	if check(string(raw)) {
		return true
	}
	for _, ps := range ExtractProtobufStrings(raw, 6) {
		if check(ps) {
			return true
		}
	}
	return false
}
