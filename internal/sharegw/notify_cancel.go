package sharegw

import (
	"sync"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

const userCanceledTerminationReason = 2

var (
	userCancelMu sync.Mutex
	userCancels  = map[string]time.Time{}
)

// MarkCascadeUserCanceled records a manual client/UI stop for cascadeID so background notification watchers skip pushing stale replies.
func MarkCascadeUserCanceled(cascadeID string) {
	if cascadeID == "" {
		return
	}
	now := time.Now()
	userCancelMu.Lock()
	defer userCancelMu.Unlock()
	if len(userCancels) > 256 {
		cutoff := now.Add(-60 * time.Second)
		for k, ts := range userCancels {
			if ts.Before(cutoff) {
				delete(userCancels, k)
			}
		}
	}
	userCancels[cascadeID] = now
}

// IsCascadeUserCanceled reports whether cascadeID was manually canceled within window.
func IsCascadeUserCanceled(cascadeID string, window time.Duration) bool {
	if cascadeID == "" {
		return false
	}
	if window <= 0 {
		window = 30 * time.Second
	}
	now := time.Now()
	userCancelMu.Lock()
	defer userCancelMu.Unlock()
	ts, ok := userCancels[cascadeID]
	if !ok {
		return false
	}
	if now.Sub(ts) > window {
		delete(userCancels, cascadeID)
		return false
	}
	return true
}

// ClearAllUserCanceledForTest clears tracked user-cancel markers during isolated unit tests.
func ClearAllUserCanceledForTest() {
	userCancelMu.Lock()
	userCancels = map[string]time.Time{}
	userCancelMu.Unlock()
}

// extractSummaryTerminationFlags inspects CascadeTrajectorySummary protobuf wire fields
// (23=killed, 25=interrupted, 28=latest_executor_termination_reason) without external generated schemas.
func extractSummaryTerminationFlags(raw []byte) (killed, interrupted bool, termReason int) {
	b := raw
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if typ == protowire.VarintType {
			v, vn := protowire.ConsumeVarint(b)
			if vn < 0 {
				break
			}
			b = b[vn:]
			switch num {
			case 23:
				killed = v != 0
			case 25:
				interrupted = v != 0
			case 28:
				termReason = int(v)
			}
			continue
		}
		fn := protowire.ConsumeFieldValue(num, typ, b)
		if fn < 0 {
			break
		}
		b = b[fn:]
	}
	return killed, interrupted, termReason
}
