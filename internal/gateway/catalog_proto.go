package gateway

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"google.golang.org/protobuf/encoding/protowire"
)

// CatalogInjectSpec describes a custom/BYOK/Codex model injected into Antigravity's model pickers.
type CatalogInjectSpec struct {
	ID            string
	DisplayName   string
	ContextWindow int
	MaxOutput     int
	SupportsImage bool
	SupportsThink bool
}

// PlaceholderID returns a deterministic MODEL_PLACEHOLDER_M1000..M1199 identifier for custom model names
// (above live CloudCode M18..M681 and below reserved custom/codex/BYOK ranges M1250..M1650).
func PlaceholderID(displayName string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.ToLower(strings.TrimSpace(displayName))))
	num := 1000 + (h.Sum32() % 200)
	return fmt.Sprintf("MODEL_PLACEHOLDER_M%d", num)
}

func isPlainUTF8Text(b []byte) bool {
	if len(b) == 0 || !utf8.Valid(b) {
		return false
	}
	for _, r := range string(b) {
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			return false
		}
		if r == unicode.ReplacementChar {
			return false
		}
	}
	return true
}

// InjectModelsIntoGRPCWeb safely decodes a gRPC-web GetAvailableModels payload using google.golang.org/protobuf/encoding/protowire
// (immune to unbounded varint/depth OOM) and appends custom model entries cleanly.
func InjectModelsIntoGRPCWeb(frame []byte, specs []CatalogInjectSpec) []byte {
	if len(specs) == 0 || len(frame) < 6 || frame[0] != 0 {
		return frame
	}
	msgLen := int(binary.BigEndian.Uint32(frame[1:5]))
	if msgLen <= 0 || 5+msgLen > len(frame) {
		return frame
	}
	msgBody := frame[5 : 5+msgLen]
	trailing := frame[5+msgLen:]

	// Identify the repeated message field number holding model entries (wire type Bytes, count >= 1).
	counts := map[protowire.Number]int{}
	samples := map[protowire.Number][]byte{}
	b := msgBody
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return frame
		}
		b = b[n:]
		vLen := protowire.ConsumeFieldValue(num, typ, b)
		if vLen < 0 {
			return frame
		}
		if typ == protowire.BytesType {
			val, _ := protowire.ConsumeBytes(b)
			counts[num]++
			if _, ok := samples[num]; !ok {
				samples[num] = val
			}
		}
		b = b[vLen:]
	}
	var bestField protowire.Number
	bestCnt := 0
	for num, c := range counts {
		if c > bestCnt {
			bestCnt = c
			bestField = num
		}
	}
	if bestField == 0 {
		return frame
	}
	// Discover sub-field types and ensure repeated entries match simple {1: id string, 2: displayName string}
	// rather than a single wrapper field or protobuf MapEntry whose field 2 is a nested message.
	if bestCnt < 2 {
		return frame
	}
	subTypes := map[protowire.Number]protowire.Type{}
	var f2Sample []byte
	sb := samples[bestField]
	for len(sb) > 0 {
		num, typ, n := protowire.ConsumeTag(sb)
		if n < 0 {
			break
		}
		sb = sb[n:]
		vLen := protowire.ConsumeFieldValue(num, typ, sb)
		if vLen < 0 {
			break
		}
		if _, exists := subTypes[num]; !exists {
			subTypes[num] = typ
			if num == 2 && typ == protowire.BytesType {
				f2Sample, _ = protowire.ConsumeBytes(sb)
			}
		}
		sb = sb[vLen:]
	}
	if subTypes[1] != protowire.BytesType || subTypes[2] != protowire.BytesType || !isPlainUTF8Text(f2Sample) {
		return frame
	}

	var outBody []byte
	outBody = append(outBody, msgBody...)
	for _, spec := range specs {
		ph := spec.ID
		if !strings.HasPrefix(ph, "MODEL_") {
			ph = PlaceholderID(spec.DisplayName)
		}
		var entry []byte
		entry = protowire.AppendTag(entry, 1, protowire.BytesType)
		entry = protowire.AppendString(entry, "models/"+ph)
		entry = protowire.AppendTag(entry, 2, protowire.BytesType)
		entry = protowire.AppendString(entry, spec.DisplayName)
		outBody = protowire.AppendTag(outBody, bestField, protowire.BytesType)
		outBody = protowire.AppendBytes(outBody, entry)
	}
	out := make([]byte, 5+len(outBody)+len(trailing))
	out[0] = frame[0]
	binary.BigEndian.PutUint32(out[1:5], uint32(len(outBody)))
	copy(out[5:], outBody)
	copy(out[5+len(outBody):], trailing)
	return out
}

// CollectInjectedCatalogSpecs reads enabled Codex, Gemini BYOK, and Custom Endpoint models from CachedStore.
func CollectInjectedCatalogSpecs(cs *accounts.CachedStore) []CatalogInjectSpec {
	if cs == nil {
		return nil
	}
	var specs []CatalogInjectSpec
	seen := map[string]bool{}
	for _, rec := range cs.Ordered {
		if rec.Provider == "google_oauth" {
			continue
		}
		rawDisc, _ := rec.RawDoc["discovered_models"].([]any)
		if len(rawDisc) > 0 {
			for _, item := range rawDisc {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if en, has := m["enabled"].(bool); has && !en {
					continue
				}
				id, _ := m["id"].(string)
				id = strings.TrimSpace(strings.TrimPrefix(id, "models/"))
				if id == "" || seen[strings.ToLower(id)] {
					continue
				}
				seen[strings.ToLower(id)] = true
				dn, _ := m["displayName"].(string)
				if dn == "" {
					dn = id
				}
				cw := rec.ContextWindow
				if mcw, ok := m["contextWindow"].(float64); ok && mcw > 0 {
					cw = int(mcw)
				}
				specs = append(specs, CatalogInjectSpec{
					ID:            id,
					DisplayName:   dn,
					ContextWindow: cw,
					MaxOutput:     65535,
					SupportsImage: true,
					SupportsThink: true,
				})
			}
			continue
		}
		if rawList, ok := rec.RawDoc["available_models"].([]any); ok {
			for _, v := range rawList {
				id, _ := v.(string)
				id = strings.TrimSpace(strings.TrimPrefix(id, "models/"))
				if id == "" || seen[strings.ToLower(id)] {
					continue
				}
				seen[strings.ToLower(id)] = true
				specs = append(specs, CatalogInjectSpec{
					ID:            id,
					DisplayName:   id,
					ContextWindow: rec.ContextWindow,
					MaxOutput:     65535,
					SupportsImage: true,
					SupportsThink: true,
				})
			}
		}
	}
	for _, item := range readCustomModelsJSONList() {
		id, _ := item["name"].(string)
		if id == "" {
			id, _ = item["id"].(string)
		}
		id = strings.TrimSpace(strings.TrimPrefix(id, "models/"))
		if id == "" || seen[strings.ToLower(id)] {
			continue
		}
		seen[strings.ToLower(id)] = true
		dn, _ := item["displayName"].(string)
		if dn == "" {
			dn = id
		}
		cw := 128000
		if fv, ok := item["contextWindow"].(float64); ok && fv > 0 {
			cw = int(fv)
		}
		specs = append(specs, CatalogInjectSpec{
			ID: id, DisplayName: dn, ContextWindow: cw, MaxOutput: 65535, SupportsImage: true, SupportsThink: true,
		})
	}
	return specs
}

// MergeCloudCodeCatalogJSON sanitizes Google fetchAvailableModels responses (removing -disabled shadows
// when healthy paid models exist) and injects active/inactive BYOK/Codex/Custom catalogs cleanly.
func MergeCloudCodeCatalogJSON(raw []byte, cs *accounts.CachedStore) []byte {
	return MergeCloudCodeCatalogJSONForAccount(raw, cs, nil)
}

// CatalogHash returns a short content digest for ETag / change tracking.
func CatalogHash(b []byte) string {
	sum := sha256.Sum256(b)
	return fmt.Sprintf("%x", sum[:8])
}

func (d *DaemonServer) handleGetAvailableModelsGRPC(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSONDaemon(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "invalid or oversized body"})
		return
	}
	target := strings.TrimSpace(r.Header.Get("X-Antigravity-LS-URL"))
	if target == "" {
		target = strings.TrimSpace(r.URL.Query().Get("ls"))
	}
	if target == "" {
		target = os.Getenv("ANTIGRAVITY_LS_URL")
	}
	if target == "" {
		w.Header().Set("Content-Type", "application/grpc-web+proto")
		_, _ = w.Write(rawBody)
		return
	}
	u, pErr := url.Parse(target)
	if pErr != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || !isLoopbackHost(u.Hostname()) {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": "invalid target LS URL"})
		return
	}
	portStr := u.Port()
	portNum, portErr := strconv.Atoi(portStr)
	if portStr == "" || portErr != nil || portNum <= 0 || portNum > 65535 {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": "invalid target LS port"})
		return
	}
	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, u.String(), bytes.NewReader(rawBody))
	if err != nil {
		writeJSONDaemon(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	upReq.Header.Set("Content-Type", "application/grpc-web+proto")
	if csrf := strings.TrimSpace(r.Header.Get("x-codeium-csrf-token")); csrf != "" {
		upReq.Header.Set("x-codeium-csrf-token", csrf)
	} else if ls := discoverLocalLS(); ls.CSRF != "" {
		upReq.Header.Set("x-codeium-csrf-token", ls.CSRF)
	}
	cli := getLSHTTPClient()
	resp, err := cli.Do(upReq)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	defer resp.Body.Close()
	buf, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	injected := InjectModelsIntoGRPCWeb(buf, CollectInjectedCatalogSpecs(accounts.GetCachedStore()))
	w.Header().Set("Content-Type", "application/grpc-web+proto")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(injected)
}

func buildCloudCodeSSEEnvelope(c StreamChunk) map[string]any {
	parts := make([]map[string]any, 0, 2+len(c.ToolCalls))
	if c.Thinking != "" {
		parts = append(parts, map[string]any{"text": c.Thinking, "thought": true})
	}
	if c.Text != "" {
		parts = append(parts, map[string]any{"text": c.Text})
	}
	for _, tc := range c.ToolCalls {
		var args map[string]any
		_ = json.Unmarshal([]byte(tc.ArgsJSON), &args)
		if args == nil {
			args = map[string]any{}
		}
		parts = append(parts, map[string]any{"functionCall": map[string]any{"id": tc.ID, "name": tc.Name, "args": args}})
	}
	if len(parts) == 0 && c.FinishReason == "" && c.Usage == nil {
		return nil
	}
	cand := map[string]any{"content": map[string]any{"role": "model", "parts": parts}}
	if c.FinishReason != "" {
		cand["finishReason"] = c.FinishReason
	}
	resp := map[string]any{"candidates": []map[string]any{cand}}
	if c.Usage != nil {
		um := map[string]any{
			"promptTokenCount":        c.Usage.InputTokens,
			"candidatesTokenCount":    c.Usage.OutputTokens,
			"cachedContentTokenCount": c.Usage.CachedInputTokens,
		}
		if c.Usage.ThinkingOutputToken > 0 {
			um["thoughtsTokenCount"] = c.Usage.ThinkingOutputToken
		}
		resp["usageMetadata"] = um
	}
	return map[string]any{"response": resp}
}
