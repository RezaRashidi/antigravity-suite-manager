package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

const maxReplayEntries = 512

// ReasoningReplayCache preserves upstream thoughtSignature metadata across tool turns.
type ReasoningReplayCache struct {
	mu      sync.Mutex
	order   []string
	entries map[string]string
}

var globalReasoningCache = &ReasoningReplayCache{entries: map[string]string{}}

// Store saves a thoughtSignature keyed by cascadeID + callID/hint.
func (c *ReasoningReplayCache) Store(cascadeID, callID, sig string) {
	if strings.TrimSpace(sig) == "" || strings.TrimSpace(callID) == "" {
		return
	}
	k := strings.ToLower(strings.TrimSpace(cascadeID)) + "|" + strings.TrimSpace(callID)
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.entries[k]; !ok {
		c.order = append(c.order, k)
		if len(c.order) > maxReplayEntries {
			evict := c.order[0]
			c.order = c.order[1:]
			delete(c.entries, evict)
		}
	}
	c.entries[k] = sig
}

// Lookup retrieves a previously recorded thoughtSignature.
func (c *ReasoningReplayCache) Lookup(cascadeID, callID string) string {
	if strings.TrimSpace(callID) == "" {
		return ""
	}
	k := strings.ToLower(strings.TrimSpace(cascadeID)) + "|" + strings.TrimSpace(callID)
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.entries[k]
}

type subagentPolicyDoc struct {
	PinnedSubagentAccount string `json:"pinnedSubagentAccount"`
	SubagentModel         string `json:"subagentModel"`
}

func readSubagentPolicyDoc() subagentPolicyDoc {
	fp := filepath.Join(accounts.AccountsDir(), "subagent_policy.json")
	var out subagentPolicyDoc
	if raw, err := os.ReadFile(fp); err == nil {
		_ = json.Unmarshal(raw, &out)
	}
	return out
}

// isUtilityBackgroundRequest classifies background utility turns (titles, summaries, commit msgs, tab autocomplete, flash-lite).
func isUtilityBackgroundRequest(r *http.Request, req GenerateRequest) bool {
	if r != nil {
		if strings.EqualFold(r.Header.Get("X-Antigravity-Background"), "1") ||
			strings.EqualFold(r.Header.Get("X-Antigravity-Task-Kind"), "background") ||
			strings.EqualFold(r.Header.Get("X-Antigravity-Task-Kind"), "utility") {
			return true
		}
	}
	lowMod := strings.ToLower(strings.TrimSpace(req.Model))
	if mapped, ok := googlePlaceholderToSlug[strings.ToUpper(lowMod)]; ok {
		lowMod = strings.ToLower(mapped)
	}
	if strings.Contains(lowMod, "flash-lite") || strings.HasPrefix(lowMod, "tab_") || strings.Contains(lowMod, "autocomplete") {
		return true
	}
	if req.RawBody != nil {
		for _, k := range []string{"requestType", "taskKind", "purpose"} {
			if s, _ := req.RawBody[k].(string); isUtilityLabel(s) {
				return true
			}
		}
		if meta, ok := req.RawBody["metadata"].(map[string]any); ok {
			for _, k := range []string{"requestType", "taskKind", "purpose"} {
				if s, _ := meta[k].(string); isUtilityLabel(s) {
					return true
				}
			}
		}
	}
	if len(req.Tools) == 0 {
		lowSys := strings.ToLower(req.SystemPrompt)
		if strings.Contains(lowSys, "generate a concise title") ||
			strings.Contains(lowSys, "conversation title") ||
			strings.Contains(lowSys, "summarize this conversation") ||
			strings.Contains(lowSys, "commit message") ||
			strings.Contains(lowSys, "tab_autocomplete") {
			return true
		}
	}
	return false
}

func isUtilityLabel(s string) bool {
	low := strings.ToLower(strings.TrimSpace(s))
	if low == "" {
		return false
	}
	return strings.Contains(low, "title") ||
		strings.Contains(low, "summary") ||
		strings.Contains(low, "summarize") ||
		strings.Contains(low, "commit") ||
		strings.HasPrefix(low, "tab_")
}

func findHealthyGoogleAccount(store *accounts.CachedStore, preferredID string) *accounts.RawAccountRecord {
	if store == nil {
		return nil
	}
	snapByID := make(map[string]accounts.Account, len(store.Snapshot.Accounts))
	for _, a := range store.Snapshot.Accounts {
		snapByID[strings.ToLower(a.Email)] = a
	}
	isHealthyGoogle := func(rec *accounts.RawAccountRecord) bool {
		if rec == nil || (rec.Provider != "" && rec.Provider != "google_oauth") {
			return false
		}
		if acc, ok := snapByID[strings.ToLower(rec.Email)]; ok {
			return accounts.IsAccountEligible(acc)
		}
		return true
	}
	if preferredID != "" {
		if rec := store.ByID[strings.ToLower(strings.TrimSpace(preferredID))]; isHealthyGoogle(rec) {
			return rec
		}
	}
	var best *accounts.RawAccountRecord
	bestScore := -1
	for _, rec := range store.Ordered {
		if !isHealthyGoogle(rec) {
			continue
		}
		sc := 0
		if acc, ok := snapByID[strings.ToLower(rec.Email)]; ok {
			sc = accounts.ScoreAccountForSwitch(acc)
		}
		if best == nil || sc > bestScore {
			best = rec
			bestScore = sc
		}
	}
	if best != nil {
		return best
	}
	for _, rec := range store.Ordered {
		if rec != nil && (rec.Provider == "" || rec.Provider == "google_oauth") {
			return rec
		}
	}
	return nil
}

// resolveSubagentOrBackgroundRoute inspects headers/policy for subagent pinning or background utility routing.
func resolveSubagentOrBackgroundRoute(r *http.Request, store *accounts.CachedStore, req GenerateRequest, defaultRec *accounts.RawAccountRecord) (*accounts.RawAccountRecord, string) {
	isSub := r != nil && (strings.EqualFold(r.Header.Get("X-Antigravity-Subagent"), "1") || r.URL.Query().Get("subagent") == "1")
	modelOverride := ""
	rec := defaultRec
	if isSub && store != nil {
		sp := readSubagentPolicyDoc()
		if sp.PinnedSubagentAccount != "" {
			if pinned := store.ByID[strings.ToLower(strings.TrimSpace(sp.PinnedSubagentAccount))]; pinned != nil {
				rec = pinned
			}
		}
		if strings.TrimSpace(sp.SubagentModel) != "" {
			modelOverride = strings.TrimSpace(sp.SubagentModel)
		}
	}
	if !isUtilityBackgroundRequest(r, req) {
		return rec, modelOverride
	}
	pol := accounts.ReadRouterPolicy()
	bg := pol.BackgroundModelRouting
	provKey := "google_oauth"
	if defaultRec != nil && defaultRec.Provider != "" {
		provKey = defaultRec.Provider
	}
	rule := accounts.BackgroundProviderRule{Mode: bg.Mode, ModelID: bg.ModelID, AccountID: bg.AccountID}
	if defaultRec != nil {
		if rAcc, ok := bg.ByAccount[strings.ToLower(defaultRec.Email)]; ok && rAcc.Mode != "" && !strings.EqualFold(rAcc.Mode, "inherit") {
			rule = rAcc
		} else if rProv, ok := bg.ByProvider[provKey]; ok && rProv.Mode != "" && !strings.EqualFold(rProv.Mode, "inherit") {
			rule = rProv
		}
	}
	mode := strings.ToLower(strings.TrimSpace(rule.Mode))
	if mode == "" || mode == "inherit" {
		mode = strings.ToLower(strings.TrimSpace(bg.Mode))
		if rule.ModelID == "" {
			rule.ModelID = bg.ModelID
		}
		if rule.AccountID == "" {
			rule.AccountID = bg.AccountID
		}
	}
	switch mode {
	case "google":
		if gRec := findHealthyGoogleAccount(store, rule.AccountID); gRec != nil {
			rec = gRec
		}
		if strings.TrimSpace(rule.ModelID) != "" {
			modelOverride = strings.TrimSpace(rule.ModelID)
		}
	case "active":
		if strings.TrimSpace(rule.ModelID) != "" {
			modelOverride = strings.TrimSpace(rule.ModelID)
		}
	case "custom":
		if rule.AccountID != "" && store != nil {
			if accRec := store.ByID[strings.ToLower(strings.TrimSpace(rule.AccountID))]; accRec != nil {
				rec = accRec
			}
		}
		if strings.TrimSpace(rule.ModelID) != "" {
			modelOverride = strings.TrimSpace(rule.ModelID)
		}
	}
	return rec, modelOverride
}
