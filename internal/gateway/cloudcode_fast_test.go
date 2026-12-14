package gateway

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unsafe"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func sharesBackingArray(sub, base []byte) bool {
	if len(sub) == 0 || len(base) == 0 {
		return false
	}
	subPtr := uintptr(unsafe.Pointer(unsafe.SliceData(sub)))
	baseStart := uintptr(unsafe.Pointer(unsafe.SliceData(base)))
	baseEnd := baseStart + uintptr(len(base))
	return subPtr >= baseStart && subPtr < baseEnd
}

func TestCloudCodeFastEnvelopeAndRewritePreservesPayload(t *testing.T) {
	bigText := strings.Repeat("hello-world-context-chunk-", 40000) // ~1 MB payload
	rawObj := map[string]any{
		"model":   "models/gemini-3-flash",
		"project": "default",
		"request": map[string]any{
			"project": "default",
			"contents": []map[string]any{
				{"role": "user", "parts": []map[string]any{
					{"text": "Artifact Directory Path: /home/test/.gemini/antigravity/brain/11111111-2222-3333-4444-555555555555\n" + bigText},
				}},
			},
			"tools": []map[string]any{
				{"functionDeclarations": []map[string]any{{"name": "read_file"}}},
			},
		},
	}
	rawBody, err := json.Marshal(rawObj)
	if err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:streamGenerateContent?alt=sse", bytes.NewReader(rawBody))
	env := parseCloudCodeEnvelopeFast(req, rawBody, nil)
	if env.meta.CascadeID != "11111111-2222-3333-4444-555555555555" {
		t.Fatalf("expected cascadeId extracted from raw bytes, got %q", env.meta.CascadeID)
	}
	if env.meta.Model != "gemini-3-flash" {
		t.Fatalf("expected model gemini-3-flash, got %q", env.meta.Model)
	}
	if env.hasChatSlash {
		t.Fatalf("expected hasChatSlash=false for normal prompt")
	}

	cand := &accounts.RawAccountRecord{Email: "user1@example.com", CloudAICompanionProj: "proj-target-123"}
	segs := rewriteCloudCodeRequestBodyFast(rawBody, &env, cand, nil, "gemini-3.5-pro", true)

	// Verify the large contents/tools segment aliases rawBody directly (true zero-copy).
	var foundLargeZeroCopy bool
	for _, p := range segs.parts {
		if len(p) > 500_000 && sharesBackingArray(p, rawBody) {
			foundLargeZeroCopy = true
			break
		}
	}
	if !foundLargeZeroCopy {
		t.Fatalf("expected large payload segment to alias rawBody without copying")
	}

	rewritten, err := io.ReadAll(segs.Reader())
	if err != nil {
		t.Fatalf("reading segments failed: %v", err)
	}
	if int64(len(rewritten)) != segs.Len() {
		t.Fatalf("segment length mismatch: Len()=%d actual=%d", segs.Len(), len(rewritten))
	}
	// Verify Reader() is reusable for retry attempts.
	rewritten2, err := io.ReadAll(segs.Reader())
	if err != nil || !bytes.Equal(rewritten, rewritten2) {
		t.Fatalf("expected repeatable Reader() output across retries")
	}

	var out map[string]any
	if err := json.Unmarshal(rewritten, &out); err != nil {
		t.Fatalf("rewritten JSON invalid: %v", err)
	}
	if out["project"] != "proj-target-123" {
		t.Fatalf("expected top-level project rewritten, got %v", out["project"])
	}
	if out["model"] != "models/gemini-3.5-pro" {
		t.Fatalf("expected model rewritten preserving models/ prefix, got %v", out["model"])
	}
	inner, _ := out["request"].(map[string]any)
	if inner["project"] != "proj-target-123" {
		t.Fatalf("expected inner request.project rewritten, got %v", inner["project"])
	}
	if !bytes.Contains(rewritten, []byte(bigText[:256])) {
		t.Fatalf("expected large contents payload preserved intact")
	}
}

func TestCloudCodeFastEdgeCasesAndInsert(t *testing.T) {
	// Missing project + missing model + escaped quotes & braces inside content string.
	rawBody := []byte(`{"request":{"contents":[{"role":"user","parts":[{"text":"escaped \"quote\" and {braces} [brackets]"}]}]}}`)
	env := parseCloudCodeEnvelopeFast(nil, rawBody, nil)
	if !env.top.valid || !env.hasInner {
		t.Fatalf("expected valid top and inner JSON scans")
	}
	cand := &accounts.RawAccountRecord{Email: "user2@example.com", CloudAICompanionProj: "proj-new"}
	segs := rewriteCloudCodeRequestBodyFast(rawBody, &env, cand, nil, "gemini-3-pro", true)
	var out map[string]any
	if err := json.Unmarshal(segs.Bytes(), &out); err != nil {
		t.Fatalf("spliced JSON invalid: %v (raw=%s)", err, string(segs.Bytes()))
	}
	if out["project"] != "proj-new" || out["model"] != "gemini-3-pro" {
		t.Fatalf("expected inserted project and model, got project=%v model=%v", out["project"], out["model"])
	}

	// Null project replaced in-place without duplicating key, and empty object insert.
	nullRaw := []byte(`{"project": null, "model": "gemini-3-flash"}`)
	nullEnv := parseCloudCodeEnvelopeFast(nil, nullRaw, nil)
	nullOut := rewriteCloudCodeRequestBodyFast(nullRaw, &nullEnv, cand, nil, "", true).Bytes()
	if bytes.Count(nullOut, []byte(`"project"`)) != 1 {
		t.Fatalf("expected single project key, got %s", string(nullOut))
	}
	var nullMap map[string]any
	if err := json.Unmarshal(nullOut, &nullMap); err != nil || nullMap["project"] != "proj-new" {
		t.Fatalf("expected null project replaced cleanly, got err=%v map=%+v", err, nullMap)
	}

	emptyRaw := []byte(`{}`)
	emptyEnv := parseCloudCodeEnvelopeFast(nil, emptyRaw, nil)
	emptyOut := rewriteCloudCodeRequestBodyFast(emptyRaw, &emptyEnv, cand, nil, "", true).Bytes()
	var emptyMap map[string]any
	if err := json.Unmarshal(emptyOut, &emptyMap); err != nil || emptyMap["project"] != "proj-new" {
		t.Fatalf("expected empty object insert valid, got err=%v raw=%s", err, string(emptyOut))
	}
}

func TestExtractThoughtTextFromChunkTyped(t *testing.T) {
	if got := extractThoughtTextFromChunk([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"plain\"}]}}]}\n\n")); got != "" {
		t.Fatalf("expected empty for non-thought chunk, got %q", got)
	}
	wrapped := []byte("event: message\ndata: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"reasoning-a\"}]}}]}}\n\n")
	if got := extractThoughtTextFromChunk(wrapped); got != "reasoning-a" {
		t.Fatalf("expected reasoning-a from wrapped chunk, got %q", got)
	}
	unwrapped := []byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\": true, \"text\": \"reasoning-b\"}]}}]}\n\n")
	if got := extractThoughtTextFromChunk(unwrapped); got != "reasoning-b" {
		t.Fatalf("expected reasoning-b from unwrapped chunk, got %q", got)
	}
}

func TestGeminiNativeZeroCopyPassthroughPreservesExtraFields(t *testing.T) {
	var gotBody []byte
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n"))
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})
	payload := `{"contents":[{"role":"user","parts":[{"text":"hi"}]}],"cachedContent":"cachedContents/abc123","safetySettings":[{"category":"HARM_CATEGORY_DANGEROUS_CONTENT","threshold":"BLOCK_NONE"}]}`
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/gemini-native/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-goog-api-key", "AIzaTestPassthroughKey")
	rr := httptest.NewRecorder()
	d.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("unexpected status %d: %s", rr.Code, rr.Body.String())
	}
	if string(gotBody) != payload {
		t.Fatalf("expected exact zero-copy passthrough body, got %s", string(gotBody))
	}
}
