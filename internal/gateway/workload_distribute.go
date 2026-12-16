package gateway

import (
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func isImageGenModel(model string) bool {
	low := strings.ToLower(strings.TrimSpace(model))
	return low == "image" ||
		strings.Contains(low, "nano-banana") ||
		strings.Contains(low, "imagen") ||
		strings.Contains(low, "-image") ||
		strings.Contains(low, "_image") ||
		strings.Contains(low, "image-gen")
}

func isClaudeSonnetOrOpusModel(model string) bool {
	low := strings.ToLower(strings.TrimSpace(model))
	return strings.Contains(low, "claude") && (strings.Contains(low, "sonnet") || strings.Contains(low, "opus"))
}

func hasConcreteCascadeBinding(store *accounts.CachedStore, cid string) bool {
	if store == nil || strings.TrimSpace(cid) == "" || len(store.Bindings) == 0 {
		return false
	}
	raw, ok := store.Bindings[cid]
	if !ok {
		return false
	}
	switch v := raw.(type) {
	case string:
		t := strings.TrimSpace(v)
		return t != "" && !strings.EqualFold(t, "Account") && !strings.EqualFold(t, "Primary (Native)")
	case map[string]any:
		t, _ := v["email"].(string)
		t = strings.TrimSpace(t)
		return t != "" && !strings.EqualFold(t, "Account") && !strings.EqualFold(t, "Primary (Native)")
	default:
		return false
	}
}

func (d *DaemonServer) eligibleDistributedCandidates(store *accounts.CachedStore, model string) []*accounts.RawAccountRecord {
	if store == nil || len(store.Ordered) == 0 {
		return nil
	}
	snapByID := make(map[string]accounts.Account, len(store.Snapshot.Accounts))
	for _, a := range store.Snapshot.Accounts {
		snapByID[strings.ToLower(strings.TrimSpace(a.Email))] = a
	}
	var cands []*accounts.RawAccountRecord
	for _, rec := range store.Ordered {
		if rec == nil || strings.TrimSpace(rec.Email) == "" {
			continue
		}
		prov := strings.ToLower(strings.TrimSpace(rec.Provider))
		if prov != "" && prov != "google_oauth" {
			continue
		}
		if acc, ok := snapByID[strings.ToLower(strings.TrimSpace(rec.Email))]; ok {
			if !accounts.IsAccountEligible(acc) || accounts.IsModelFamilyExhausted(acc, model) {
				continue
			}
		}
		if !accountSupportsModel(rec, model) {
			continue
		}
		ref := rawRecordToAccountRef(rec)
		if !d.pool.IsHealthy(ref.ID) {
			continue
		}
		cands = append(cands, rec)
	}
	return cands
}

// resolveDistributedPrimary applies optional cross-account WorkloadDistribution for Image Gen and Claude Sonnet/Opus.
// Returns the chosen primary record, whether distribution took effect, and whether the caller should persist chat binding.
func (d *DaemonServer) resolveDistributedPrimary(
	store *accounts.CachedStore,
	model string,
	cascadeID string,
	fallback *accounts.RawAccountRecord,
) (*accounts.RawAccountRecord, bool, bool) {
	if store == nil || len(store.Ordered) == 0 {
		return fallback, false, false
	}
	if fallback != nil {
		p := strings.ToLower(strings.TrimSpace(fallback.Provider))
		if p != "" && p != "google_oauth" {
			return fallback, false, false
		}
	}
	wl := store.Policy.WorkloadDistribution
	if isImageGenModel(model) && wl.ImageMode == "round_robin" {
		cands := d.eligibleDistributedCandidates(store, model)
		if len(cands) == 0 {
			return fallback, false, false
		}
		idx := d.imageRR.Add(1) - 1
		return cands[idx%uint64(len(cands))], true, false
	}
	if isClaudeSonnetOrOpusModel(model) && (wl.ClaudeMode == "per_chat" || wl.ClaudeMode == "per_request") {
		if wl.ClaudeMode == "per_chat" && hasConcreteCascadeBinding(store, cascadeID) {
			return fallback, false, false
		}
		cands := d.eligibleDistributedCandidates(store, model)
		if len(cands) == 0 {
			return fallback, false, false
		}
		idx := d.claudeRR.Add(1) - 1
		pick := cands[idx%uint64(len(cands))]
		return pick, true, wl.ClaudeMode == "per_chat"
	}
	return fallback, false, false
}
