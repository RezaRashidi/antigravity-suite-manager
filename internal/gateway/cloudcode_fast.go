package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

type cloudCodeEnvelope struct {
	top          jsonObjectScan
	inner        jsonObjectScan
	hasInner     bool
	meta         GenerateRequest
	hasChatSlash bool
}

func rawJSONString(raw []byte) (string, bool) {
	if len(raw) < 2 || raw[0] != '"' || raw[len(raw)-1] != '"' {
		return "", false
	}
	inner := raw[1 : len(raw)-1]
	if bytes.IndexByte(inner, '\\') < 0 {
		return string(inner), true
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func firstCascadeRaw(raw []byte, obj *jsonObjectScan) string {
	if obj == nil || !obj.valid {
		return ""
	}
	for _, k := range cascadeFieldNames {
		if b, ok := obj.slice(raw, k); ok {
			if s, okStr := rawJSONString(b); okStr && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func extractCascadeIDFromRaw(r *http.Request, rawBody []byte, top, inner *jsonObjectScan, store *accounts.CachedStore) string {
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
	for _, scope := range []*jsonObjectScan{top, inner} {
		if scope == nil || !scope.valid {
			continue
		}
		if cid := firstCascadeRaw(rawBody, scope); cid != "" {
			return cid
		}
		if metaSpan, ok := scope.fields["metadata"]; ok && metaSpan.end-metaSpan.start > 2 {
			if metaObj, okMeta := scanJSONObject(rawBody, metaSpan.start, metaSpan.end); okMeta {
				if cid := firstCascadeRaw(rawBody, &metaObj); cid != "" {
					return cid
				}
			}
		}
	}
	if len(rawBody) > 0 {
		if m := reArtifactBrainCascade.FindSubmatch(rawBody); len(m) == 2 {
			return strings.TrimSpace(string(m[1]))
		}
		if store == nil {
			store = accounts.GetCachedStore()
		}
		if store != nil && len(store.Bindings) > 0 {
			for cid := range store.Bindings {
				if strings.HasPrefix(cid, "__") || len(cid) < 8 || cid == "default" {
					continue
				}
				if bytes.Contains(rawBody, []byte(cid)) {
					return cid
				}
			}
		}
	}
	return ""
}

// parseCloudCodeEnvelopeFast extracts routing metadata via zero-copy top-level JSON span scanning
// without copying or decoding multi-megabyte conversation contents or tool schemas.
func parseCloudCodeEnvelopeFast(r *http.Request, rawBody []byte, store *accounts.CachedStore) cloudCodeEnvelope {
	var env cloudCodeEnvelope
	if len(rawBody) == 0 {
		env.meta = GenerateRequest{Stream: true, CascadeID: extractCascadeIDFromRaw(r, nil, nil, nil, store)}
		return env
	}
	if top, ok := scanJSONObject(rawBody, 0, len(rawBody)); ok {
		env.top = top
		if reqSpan, hasReq := top.fields["request"]; hasReq && reqSpan.end-reqSpan.start > 2 && rawBody[reqSpan.start] == '{' {
			if inner, okIn := scanJSONObject(rawBody, reqSpan.start, reqSpan.end); okIn {
				env.inner = inner
				env.hasInner = true
			}
		}
	}

	var topPtr, innerPtr *jsonObjectScan
	if env.top.valid {
		topPtr = &env.top
	}
	if env.hasInner {
		innerPtr = &env.inner
	}
	req := GenerateRequest{
		CascadeID: extractCascadeIDFromRaw(r, rawBody, topPtr, innerPtr, store),
		Stream:    true,
	}
	if env.top.valid {
		if rawMod, ok := env.top.slice(rawBody, "model"); ok {
			if m, okStr := rawJSONString(rawMod); okStr && m != "" {
				req.Model = strings.TrimPrefix(strings.TrimSpace(m), "models/")
			}
		}
		tinyMeta := map[string]any{}
		for _, k := range []string{"requestType", "taskKind", "purpose"} {
			if b, ok := env.top.slice(rawBody, k); ok {
				if s, okStr := rawJSONString(b); okStr && s != "" {
					tinyMeta[k] = s
				}
			}
		}
		if rawMeta, ok := env.top.slice(rawBody, "metadata"); ok && len(rawMeta) > 2 && len(rawMeta) < 64*1024 {
			var metaObj map[string]any
			if json.Unmarshal(rawMeta, &metaObj) == nil && metaObj != nil {
				tinyMeta["metadata"] = metaObj
			}
		}
		if len(tinyMeta) > 0 {
			req.RawBody = tinyMeta
		}
	}

	scope := innerPtr
	if scope == nil {
		scope = topPtr
	}
	if scope != nil {
		rawTools, _ := scope.slice(rawBody, "tools")
		rawTools = bytes.TrimSpace(rawTools)
		hasTools := len(rawTools) > 2 && !bytes.Equal(rawTools, []byte("null")) && !bytes.Equal(rawTools, []byte("[]"))
		if hasTools {
			req.Tools = []ToolDecl{{Name: "_raw"}}
		} else if rawSys, ok := scope.slice(rawBody, "systemInstruction"); ok && len(rawSys) > 2 && len(rawSys) < 64*1024 {
			var sysObj map[string]any
			if json.Unmarshal(rawSys, &sysObj) == nil {
				req.SystemPrompt = extractPartsText(sysObj["parts"])
			}
		} else if rawSysStr, ok := scope.slice(rawBody, "system"); ok {
			if sysStr, okStr := rawJSONString(rawSysStr); okStr && sysStr != "" {
				req.SystemPrompt = sysStr
			}
		}
	}

	env.meta = req
	env.hasChatSlash = bytes.Contains(rawBody, []byte("/accounts")) ||
		bytes.Contains(rawBody, []byte("/switch")) ||
		bytes.Contains(rawBody, []byte("/whoami"))
	return env
}

// rewriteCloudCodeRequestBodyFast splices only project/model fields into zero-copy segments of rawBody,
// never copying or re-marshaling multi-MB contents/tools payloads.
func rewriteCloudCodeRequestBodyFast(rawBody []byte, env *cloudCodeEnvelope, cand *accounts.RawAccountRecord, store *accounts.CachedStore, modelOverride string, isGen bool) bodySegments {
	if len(rawBody) == 0 || env == nil || !env.top.valid {
		return newRawBodySegments(rawBody)
	}
	targetProj := ""
	if cand != nil {
		targetProj = strings.TrimSpace(cand.CloudAICompanionProj)
	}
	otherProjs := map[string]bool{}
	if store != nil && targetProj != "" {
		for _, rec := range store.Ordered {
			if rec == nil {
				continue
			}
			p := strings.TrimSpace(rec.CloudAICompanionProj)
			if p != "" && p != targetProj {
				otherProjs[p] = true
			}
		}
	}
	shouldRewriteProj := func(cur string) bool {
		c := strings.TrimSpace(cur)
		return c == "" || c == "default" || c == "aicode-consumers" || otherProjs[c]
	}

	var patches []rawBodyPatch
	var topInserts [][]byte
	if targetProj != "" {
		quotedProj, _ := json.Marshal(targetProj)
		if sp, exists := env.top.fields["project"]; exists {
			if curProj, ok := rawJSONString(rawBody[sp.start:sp.end]); ok {
				if curProj != targetProj && shouldRewriteProj(curProj) {
					patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedProj})
				}
			} else if isGen {
				patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedProj})
			}
		} else if isGen {
			topInserts = append(topInserts, append([]byte(`"project":`), quotedProj...))
		}
		if sp, exists := env.top.fields["cloudaicompanionProject"]; exists {
			if curCC, ok := rawJSONString(rawBody[sp.start:sp.end]); ok && curCC != targetProj && shouldRewriteProj(curCC) {
				patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedProj})
			}
		}
		if env.hasInner {
			if sp, exists := env.inner.fields["project"]; exists {
				if curProj, ok := rawJSONString(rawBody[sp.start:sp.end]); ok && curProj != targetProj && shouldRewriteProj(curProj) {
					patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedProj})
				}
			}
			if sp, exists := env.inner.fields["cloudaicompanionProject"]; exists {
				if curCC, ok := rawJSONString(rawBody[sp.start:sp.end]); ok && curCC != targetProj && shouldRewriteProj(curCC) {
					patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedProj})
				}
			}
		}
	}

	if mo := strings.TrimSpace(modelOverride); mo != "" {
		sp, exists := env.top.fields["model"]
		var curMod string
		if exists {
			curMod, _ = rawJSONString(rawBody[sp.start:sp.end])
		}
		cleanCur := strings.TrimPrefix(strings.TrimSpace(curMod), "models/")
		cleanMo := strings.TrimPrefix(mo, "models/")
		if cleanCur != cleanMo {
			nextMod := cleanMo
			if strings.HasPrefix(strings.TrimSpace(curMod), "models/") {
				nextMod = "models/" + cleanMo
			}
			quotedMod, _ := json.Marshal(nextMod)
			if exists {
				patches = append(patches, rawBodyPatch{start: sp.start, end: sp.end, repl: quotedMod})
			} else {
				topInserts = append(topInserts, append([]byte(`"model":`), quotedMod...))
			}
		}
	}

	if len(topInserts) > 0 {
		joined := bytes.Join(topInserts, []byte{','})
		if !env.top.empty {
			joined = append(joined, ',')
		}
		pos := env.top.openBrace + 1
		patches = append(patches, rawBodyPatch{start: pos, end: pos, repl: joined})
	}
	return buildSplicedBodySegments(rawBody, patches)
}
