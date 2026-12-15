package gateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

var (
	sseThoughtTrue  = []byte(`"thought":true`)
	sseFunctionCall = []byte(`"functionCall"`)
	sseTokenCount   = []byte("TokenCount")
	sseThoughtHint  = []byte(`"thought"`)
	sseDataPrefix   = []byte("data:")
	sseErrorKey     = []byte(`"error"`)
)

const maxSSEErrLineBytes = 32 * 1024

type sseThoughtPart struct {
	Thought bool   `json:"thought"`
	Text    string `json:"text"`
}

type sseThoughtCandidate struct {
	Content struct {
		Parts []sseThoughtPart `json:"parts"`
	} `json:"content"`
}

type sseThoughtPayload struct {
	Response *struct {
		Candidates []sseThoughtCandidate `json:"candidates"`
	} `json:"response"`
	Candidates []sseThoughtCandidate `json:"candidates"`
}

func extractThoughtTextFromChunk(chunk []byte) string {
	if !bytes.Contains(chunk, sseThoughtHint) {
		return ""
	}
	for rem := chunk; len(rem) > 0; {
		var line []byte
		if idx := bytes.IndexByte(rem, '\n'); idx >= 0 {
			line = rem[:idx]
			rem = rem[idx+1:]
		} else {
			line = rem
			rem = nil
		}
		tr := bytes.TrimSpace(line)
		if !bytes.HasPrefix(tr, sseDataPrefix) {
			continue
		}
		payload := bytes.TrimSpace(tr[len(sseDataPrefix):])
		if len(payload) == 0 || payload[0] != '{' {
			continue
		}
		var env sseThoughtPayload
		if json.Unmarshal(payload, &env) != nil {
			continue
		}
		cands := env.Candidates
		if env.Response != nil && len(env.Response.Candidates) > 0 {
			cands = env.Response.Candidates
		}
		if len(cands) == 0 {
			continue
		}
		for _, p := range cands[0].Content.Parts {
			if p.Thought && p.Text != "" {
				return p.Text
			}
		}
	}
	return ""
}

type sseStreamError struct {
	Code    int
	Status  string
	Message string
	Snippet string
}

func (e *sseStreamError) Summary() string {
	if e == nil {
		return ""
	}
	status := strings.TrimSpace(e.Status)
	if status == "" {
		status = "SSE_ERROR"
	}
	msg := strings.TrimSpace(e.Message)
	if msg == "" {
		msg = "in-stream error event"
	}
	if e.Code > 0 {
		return fmt.Sprintf("SSE %s (HTTP %d): %s", status, e.Code, msg)
	}
	return fmt.Sprintf("SSE %s: %s", status, msg)
}

// sseErrorScanner inspects HTTP 200 SSE/JSON stream chunks line-by-line with bounded
// memory to detect top-level in-stream {"error": ...} payloads without false positives.
type sseErrorScanner struct {
	lineBuf  []byte
	skipLine bool
	err      *sseStreamError
}

func (s *sseErrorScanner) Error() *sseStreamError {
	if s == nil {
		return nil
	}
	return s.err
}

func (s *sseErrorScanner) Feed(chunk []byte, isSSE bool) {
	if s.err != nil || len(chunk) == 0 {
		return
	}
	for len(chunk) > 0 {
		if nl := bytes.IndexByte(chunk, '\n'); nl >= 0 {
			if !s.skipLine {
				if len(s.lineBuf)+nl <= maxSSEErrLineBytes {
					s.lineBuf = append(s.lineBuf, chunk[:nl]...)
					s.inspectLine(s.lineBuf, isSSE)
				}
			}
			s.lineBuf = s.lineBuf[:0]
			s.skipLine = false
			chunk = chunk[nl+1:]
			if s.err != nil {
				return
			}
			continue
		}
		if !s.skipLine {
			if len(s.lineBuf)+len(chunk) > maxSSEErrLineBytes {
				s.lineBuf = s.lineBuf[:0]
				s.skipLine = true
			} else {
				s.lineBuf = append(s.lineBuf, chunk...)
			}
		}
		break
	}
}

func (s *sseErrorScanner) Flush(isSSE bool) {
	if s.err != nil || s.skipLine || len(s.lineBuf) == 0 {
		s.lineBuf = s.lineBuf[:0]
		s.skipLine = false
		return
	}
	s.inspectLine(s.lineBuf, isSSE)
	s.lineBuf = s.lineBuf[:0]
	s.skipLine = false
}

func (s *sseErrorScanner) inspectLine(line []byte, isSSE bool) {
	tr := bytes.TrimSpace(line)
	if len(tr) < 10 || !bytes.Contains(tr, sseErrorKey) {
		return
	}
	var payload []byte
	if bytes.HasPrefix(tr, sseDataPrefix) {
		payload = bytes.TrimSpace(tr[len(sseDataPrefix):])
	} else if !isSSE && tr[0] == '{' {
		payload = tr
	} else {
		return
	}
	if len(payload) < 10 || payload[0] != '{' {
		return
	}
	var env struct {
		Error json.RawMessage `json:"error"`
	}
	if json.Unmarshal(payload, &env) != nil {
		return
	}
	rawErr := bytes.TrimSpace(env.Error)
	if len(rawErr) == 0 || bytes.Equal(rawErr, []byte("null")) {
		return
	}
	parsed := &sseStreamError{}
	if rawErr[0] == '{' {
		var obj struct {
			Code    int    `json:"code"`
			Status  string `json:"status"`
			Message string `json:"message"`
		}
		if json.Unmarshal(rawErr, &obj) == nil {
			parsed.Code = obj.Code
			parsed.Status = strings.TrimSpace(obj.Status)
			parsed.Message = strings.TrimSpace(obj.Message)
		}
	} else if rawErr[0] == '"' {
		var msg string
		if json.Unmarshal(rawErr, &msg) == nil {
			parsed.Message = strings.TrimSpace(msg)
		}
	}
	snip := redact.Text(string(payload))
	if len(snip) > 512 {
		snip = snip[:512] + "..."
	}
	parsed.Snippet = snip
	s.err = parsed
}

// streamTail keeps a rolling window of the most recent stream bytes so markers
// that straddle two reads (TokenCount, "thought":true) stay detectable even when
// a gzip/SSE read boundary falls in the middle of them.
type streamTail struct {
	buf [4096]byte
	n   int
}

// window returns the current tail bytes without advancing the window. The slice
// aliases the internal buffer and is invalidated by the next push.
func (t *streamTail) window() []byte { return t.buf[:t.n] }

// push appends chunk to the rolling window, keeping at most len(buf) bytes, and
// returns the updated window (valid only until the next push).
func (t *streamTail) push(chunk []byte) []byte {
	if len(chunk) >= len(t.buf) {
		copy(t.buf[:], chunk[len(chunk)-len(t.buf):])
		t.n = len(t.buf)
		return t.buf[:t.n]
	}
	if t.n+len(chunk) <= len(t.buf) {
		copy(t.buf[t.n:], chunk)
		t.n += len(chunk)
		return t.buf[:t.n]
	}
	keep := len(t.buf) - len(chunk)
	copy(t.buf[:keep], t.buf[t.n-keep:t.n])
	copy(t.buf[keep:], chunk)
	t.n = len(t.buf)
	return t.buf[:t.n]
}

// markerStraddles reports whether marker starts in prev and ends in cur, i.e. it
// spans the read boundary. A marker fully inside cur is found by a plain
// bytes.Contains on cur instead, and one fully inside prev must not be
// re-counted for this chunk (that would attribute later output as thinking).
func markerStraddles(prev, cur, marker []byte) bool {
	if len(marker) < 2 || len(prev) == 0 || len(cur) == 0 {
		return false
	}
	k := len(marker) - 1
	if k > len(prev) {
		k = len(prev)
	}
	n := len(marker) - 1
	if n > len(cur) {
		n = len(cur)
	}
	var edge [64]byte
	if k+n > len(edge) {
		return false
	}
	copy(edge[:k], prev[len(prev)-k:])
	copy(edge[k:k+n], cur[:n])
	buf := edge[:k+n]
	for s := 0; s+len(marker) <= len(buf); s++ {
		if s+len(marker) > k && bytes.Equal(buf[s:s+len(marker)], marker) {
			return true
		}
	}
	return false
}

// streamOutcome classifies how a bridge loop ended: the telemetry abort reason
// and whether the upstream response was fully served. A mid-stream read error
// means the stream truncated, and a watchdog abort means we cut it ourselves, so
// neither may clear unhealthy flags or record a completed turn. A client-side
// write error is different: the upstream tokens were consumed, so the turn is
// still accounted even though the client is gone.
func streamOutcome(writeErr, readErr error, wdReason string) (string, bool) {
	reason := ""
	if writeErr != nil {
		reason = writeErr.Error()
	} else if readErr != nil {
		reason = readErr.Error()
	}
	served := readErr == nil && wdReason == ""
	if wdReason != "" {
		reason = wdReason
	}
	return reason, served
}

// accountSupportsModel reports whether rec supports model when available_model_ids are known.
// It fails open when no model list has been cached yet or when model is a Google placeholder/empty.
func accountSupportsModel(rec *accounts.RawAccountRecord, model string) bool {
	if rec == nil {
		return true
	}
	m := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(model), "models/"))
	if m == "" || strings.HasPrefix(m, "model_placeholder_") || strings.HasPrefix(m, "model_google_") {
		return true
	}
	if len(rec.AvailableModels) == 0 {
		return true
	}
	for _, id := range rec.AvailableModels {
		if strings.EqualFold(strings.TrimSpace(id), m) {
			return true
		}
	}
	// Accept tiered/thinking suffix variants of a listed base slug (e.g. -tiered-high vs -high).
	base := strings.TrimSuffix(m, "-xhigh")
	base = strings.TrimSuffix(base, "-high")
	base = strings.TrimSuffix(base, "-medium")
	base = strings.TrimSuffix(base, "-low")
	base = strings.TrimSuffix(base, "-tiered")
	for _, id := range rec.AvailableModels {
		lid := strings.ToLower(strings.TrimSpace(id))
		if base != "" && strings.HasPrefix(lid, base) {
			return true
		}
	}
	return false
}

// capRuntimeCooldown bounds runtime 429/503 pool and disk lockouts so multi-hour
// window reset timestamps in CloudCode errors do not quarantine healthy Paid accounts.
func capRuntime429Cooldown(store *accounts.CachedStore, email string, parsed time.Duration) time.Duration {
	if parsed <= 0 {
		parsed = 60 * time.Second
	}
	hasQuota := false
	if store != nil && email != "" {
		for _, a := range store.Snapshot.Accounts {
			if strings.EqualFold(a.Email, email) {
				hasQuota = accounts.HasRemainingQuota(a)
				break
			}
		}
	}
	limit := 10 * time.Minute
	if hasQuota {
		limit = 2 * time.Minute
	}
	if parsed > limit {
		return limit
	}
	return parsed
}

func isFreeTierPaidModelLicenseMismatch(cand *accounts.RawAccountRecord, model, accReason string) bool {
	if cand == nil || accReason != "no_license" {
		return false
	}
	if inferAccountTierRank(cand) != 0 {
		return false
	}
	low := strings.ToLower(strings.TrimSpace(model))
	if strings.Contains(low, "claude") || strings.Contains(low, "carbon") || strings.Contains(low, "neon") || strings.Contains(low, "orchestrator") || strings.Contains(low, "hydrogen") {
		return true
	}
	return !accountSupportsModel(cand, model)
}
