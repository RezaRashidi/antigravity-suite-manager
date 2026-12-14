package sharegw

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

var (
	reConnectRPCPath = regexp.MustCompile(`^/(?:\$rpc/)?[a-zA-Z0-9_.]+\.[A-Za-z0-9_]+Service/([A-Za-z0-9_]+)$`)
	reShareTokenSeg  = regexp.MustCompile(`^/s/([^/]+)(/.*)?$`)
)

// NormalizeGatewayURL validates path characters, rejects traversal/backslashes/double-slashes, and cleans path.
func NormalizeGatewayURL(rawURL string) (pathname, search, cleanPath, full string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return "", "", "", "", false
	}
	rawPath := u.EscapedPath()
	if rawPath == "" {
		rawPath = "/"
	}
	if strings.ContainsRune(rawPath, '\\') || strings.Contains(rawPath, "//") {
		return "", "", "", "", false
	}
	decPath, dErr := url.PathUnescape(rawPath)
	if dErr != nil || strings.ContainsRune(decPath, 0) || strings.ContainsRune(decPath, '\\') {
		return "", "", "", "", false
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return "", "", "", "", false
		}
	}
	for _, seg := range strings.Split(decPath, "/") {
		if seg == ".." {
			return "", "", "", "", false
		}
	}
	norm := path.Clean(decPath)
	if !strings.HasPrefix(norm, "/") {
		norm = "/" + norm
	}
	trimmed := strings.TrimRight(norm, "/")
	if trimmed == "" {
		trimmed = "/"
	}
	q := u.RawQuery
	fullOut := norm
	if q != "" {
		fullOut += "?" + q
	}
	return norm, q, trimmed, fullOut, true
}

// parseSharePath extracts token, relative rest, and effective stripped path for /s/<token>/<rest> URLs.
func parseSharePath(normPath string) (token, rest, effectivePath, effectiveTrimmed string, hasSharePrefix bool) {
	if normPath != "/s" && !strings.HasPrefix(normPath, "/s/") {
		trimmed := strings.TrimRight(normPath, "/")
		if trimmed == "" {
			trimmed = "/"
		}
		return "", "", normPath, trimmed, false
	}
	tail := ""
	if normPath != "/s" {
		tail = strings.TrimPrefix(normPath, "/s/")
	}
	token, rest, _ = strings.Cut(tail, "/")
	effectivePath = "/"
	if rest != "" {
		effectivePath = "/" + rest
	}
	effectiveTrimmed = strings.TrimRight(effectivePath, "/")
	if effectiveTrimmed == "" {
		effectiveTrimmed = "/"
	}
	return token, rest, effectivePath, effectiveTrimmed, true
}

// ExtractConnectGetMessageBuf safely decodes ConnectRPC GET ?message= (JSON, proto, or base64=1).
func ExtractConnectGetMessageBuf(rawURL string) []byte {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil
	}
	q := u.Query()
	if q.Has("message") {
		msg := q.Get("message")
		b64Flag := q.Get("base64")
		enc := strings.ToLower(q.Get("encoding"))
		if b64Flag == "1" || strings.EqualFold(b64Flag, "true") || (enc == "proto" && len(msg) >= 4) {
			norm := strings.NewReplacer("-", "+", "_", "/").Replace(msg)
			if raw, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(norm, "=")); err == nil {
				return raw
			}
			if raw, err := base64.StdEncoding.DecodeString(norm); err == nil {
				return raw
			}
		}
		return []byte(msg)
	}
	if u.RawQuery != "" {
		if raw, err := url.QueryUnescape(u.RawQuery); err == nil {
			return []byte(raw)
		}
		return []byte(u.RawQuery)
	}
	return nil
}

func isConnectRPCPath(p string) bool {
	return reConnectRPCPath.MatchString(p)
}

func isTrajectoryListRPC(p string) bool {
	m := reConnectRPCPath.FindStringSubmatch(p)
	if len(m) < 2 {
		return false
	}
	return filteredListMethods[m[1]]
}

func isSummaryStreamRPC(p string) bool {
	m := reConnectRPCPath.FindStringSubmatch(p)
	return len(m) >= 2 && m[1] == "JetboxSubscribeToSummaries"
}

func isBlockedGuestPagePath(normPath string, entry *ShareEntry) bool {
	p := strings.TrimRight(normPath, "/")
	if p == "" {
		p = "/"
	}
	for _, blk := range []string{
		"/settings", "/customizations", "/sidecars", "/feeds",
		"/chatski-connect", "/auth", "/debug",
		"/api/multi-account", "/api/usage", "/api/experiments", "/api/turbo", "/api/updater", "/api/share",
	} {
		if p == blk || strings.HasPrefix(p, blk+"/") {
			return true
		}
	}
	if entry != nil {
		allowed := entry.CascadeID
		if allowed == "" {
			allowed = entry.ConversationID
		}
		for _, pref := range []string{"/c/", "/chat/", "/view/", "/forked/"} {
			if strings.HasPrefix(p, pref) {
				reqID, _, _ := strings.Cut(strings.TrimPrefix(p, pref), "/")
				if reqID != "" && allowed != "" && !strings.EqualFold(reqID, allowed) {
					return true
				}
			}
		}
	}
	return false
}

func collectJSONKeyUUIDs(v any, parentKey string, out *[]struct{ key, uuid string }, depth int) {
	if depth > 8 || len(*out) > 256 {
		return
	}
	switch x := v.(type) {
	case string:
		for _, m := range reConvUUID.FindAllString(x, -1) {
			*out = append(*out, struct{ key, uuid string }{strings.ToLower(parentKey), strings.ToLower(m)})
		}
	case []any:
		for _, item := range x {
			collectJSONKeyUUIDs(item, parentKey, out, depth+1)
		}
	case map[string]any:
		for k, val := range x {
			collectJSONKeyUUIDs(val, k, out, depth+1)
		}
	}
}

func isDiskConversationUUID(uuid string) bool {
	if uuid == "" || strings.ContainsAny(uuid, `/\..`) {
		return false
	}
	agDir := filepath.Join(paths.HomeDir(), ".gemini", "antigravity")
	if _, err := os.Stat(filepath.Join(agDir, "brain", uuid)); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(agDir, "conversations", uuid+".pb")); err == nil {
		return true
	}
	return false
}

func filterTrajectoriesJSON(raw []byte, allowedCID string) []byte {
	if allowedCID == "" {
		return raw
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return []byte{} // fail closed if non-JSON
	}
	for _, k := range []string{"trajectorySummaries", "trajectories", "summaries", "conversations", "sessions"} {
		switch v := doc[k].(type) {
		case map[string]any:
			kept := map[string]any{}
			if val, exists := v[allowedCID]; exists {
				kept[allowedCID] = val
			}
			doc[k] = kept
		case []any:
			var kept []any
			for _, it := range v {
				if m, ok := it.(map[string]any); ok {
					id, _ := m["cascadeId"].(string)
					if id == "" {
						id, _ = m["conversationId"].(string)
					}
					if strings.EqualFold(id, allowedCID) {
						kept = append(kept, m)
					}
				}
			}
			if kept == nil {
				kept = []any{}
			}
			doc[k] = kept
		}
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return []byte("{}")
	}
	return out
}

func filterSummariesJSON(raw []byte, allowedCID string, allowFiles bool) []byte {
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return []byte{}
	}
	if !allowFiles {
		delete(doc, "workspaces")
		delete(doc, "workingDirectories")
		delete(doc, "projects")
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return raw
	}
	return filterTrajectoriesJSON(out, allowedCID)
}
