package gateway

import (
	"bytes"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

var (
	sseThoughtTrue  = []byte(`"thought":true`)
	sseFunctionCall = []byte(`"functionCall"`)
	sseTokenCount   = []byte("TokenCount")
)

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
