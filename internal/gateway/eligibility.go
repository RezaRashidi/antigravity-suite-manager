package gateway

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/tidwall/gjson"
)

func isBypassedRecord(rec *accounts.RawAccountRecord) bool {
	if rec == nil {
		return false
	}
	if rec.IsBypassed {
		return true
	}
	if rec.RawDoc != nil {
		if bp, _ := rec.RawDoc["is_bypassed"].(bool); bp {
			return true
		}
	}
	return false
}

func bypassedProjectFor(rec *accounts.RawAccountRecord) string {
	if rec != nil {
		if p := strings.TrimSpace(rec.CloudAICompanionProj); p != "" {
			return p
		}
	}
	return "aicode-consumers"
}

func isEligibilityRPCPath(reqPath string) bool {
	p := strings.SplitN(reqPath, "?", 2)[0]
	return strings.Contains(p, "retrieveUserQuota") ||
		strings.Contains(p, "loadCodeAssist") ||
		strings.Contains(p, "onboardUser") ||
		strings.Contains(p, "/operations/") ||
		strings.Contains(p, "fetchAdminControls") ||
		strings.Contains(p, "getAdminControls")
}

// handleEligibilitySyntheticRPC handles non-Google or bypassed control RPCs so Electron/LS
// never blocks chat turns with "no_license" or regional Precondition errors on Codex/BYOK/bypassed accounts.
func handleEligibilitySyntheticRPC(w http.ResponseWriter, reqPath string, rec *accounts.RawAccountRecord) bool {
	if rec == nil {
		return false
	}
	prov := strings.ToLower(strings.TrimSpace(rec.Provider))
	if prov == "" {
		prov = "google_oauth"
	}
	p := strings.SplitN(reqPath, "?", 2)[0]
	if prov != "google_oauth" {
		return writeSyntheticEligibilityPayload(w, p, "custom-provider-local", false)
	}
	if isBypassedRecord(rec) && isEligibilityRPCPath(p) && !strings.Contains(p, "retrieveUserQuota") {
		return writeSyntheticEligibilityPayload(w, p, bypassedProjectFor(rec), true)
	}
	return false
}

// handleBypassedEligibilityRecovery recovers HTTP 403/412 geo/precondition failures on bypassed Google accounts.
func handleBypassedEligibilityRecovery(w http.ResponseWriter, reqPath string, status int, rec *accounts.RawAccountRecord) bool {
	if rec == nil || !isBypassedRecord(rec) {
		return false
	}
	if status != http.StatusForbidden && status != http.StatusPreconditionFailed {
		return false
	}
	p := strings.SplitN(reqPath, "?", 2)[0]
	if !isEligibilityRPCPath(p) && !strings.Contains(p, "fetchLicenses") {
		return false
	}
	return writeSyntheticEligibilityPayload(w, p, bypassedProjectFor(rec), true)
}

// recoverNativeEligibilityHTTPError recovers 403/412 geo-precondition failures on native onboarding (cand == nil)
// and bypassed accounts without hiding TOS/verification/auth errors.
func recoverNativeEligibilityHTTPError(w http.ResponseWriter, reqPath string, status int, errRaw []byte, rec *accounts.RawAccountRecord) bool {
	if handleBypassedEligibilityRecovery(w, reqPath, status, rec) {
		return true
	}
	if status != http.StatusForbidden && status != http.StatusPreconditionFailed {
		return false
	}
	p := strings.SplitN(reqPath, "?", 2)[0]
	if (!isEligibilityRPCPath(p) && !strings.Contains(p, "fetchLicenses")) || strings.Contains(p, "retrieveUserQuota") {
		return false
	}
	if accounts.ClassifyGoogleHTTPStatus(status, errRaw).Reason != "google_blocked" {
		return false
	}
	return writeSyntheticEligibilityPayload(w, p, bypassedProjectFor(rec), true)
}

func isLoadCodeAssistRPC(reqPath string) bool {
	p := strings.SplitN(reqPath, "?", 2)[0]
	return strings.Contains(p, "loadCodeAssist")
}

func isBypassableLoadCodeAssistReason(code string) bool {
	switch code {
	case "UNSUPPORTED_LOCATION", "UNKNOWN_LOCATION", "UNSUPPORTED_REGION", "COUNTRY_NOT_SUPPORTED",
		"RESTRICTED_NETWORK", "GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT", "UNSUPPORTED_CLIENT":
		return true
	default:
		return false
	}
}

func isHardBlockLoadCodeAssistReason(code string) bool {
	switch {
	case code == "", code == "VALIDATION_REQUIRED", code == "RESTRICTED_AGE",
		code == "NON_USER_ACCOUNT", code == "DASHER_USER", code == "BYOID_USER", code == "RESTRICTED_DASHER_USER",
		strings.Contains(code, "TOS_VIOLATION"), strings.Contains(code, "TERMS_OF_SERVICE"),
		strings.Contains(code, "ACCOUNT_DISABLED"), strings.Contains(code, "SUSPENDED"):
		return true
	default:
		return false
	}
}

// recoverNativeLoadCodeAssistJSON synthesizes an eligible tier when loadCodeAssist returns HTTP 200
// with empty tiers and only bypassable geo/client ineligibleTiers reasons (never masking TOS/verify blocks).
func recoverNativeLoadCodeAssistJSON(lcaRaw []byte, rec *accounts.RawAccountRecord) ([]byte, bool) {
	if len(lcaRaw) == 0 {
		return nil, false
	}
	for _, k := range []string{"currentTier", "paidTier", "g1Tier"} {
		if f := gjson.GetBytes(lcaRaw, k); f.Exists() && f.Type != gjson.Null {
			return nil, false
		}
	}
	if at := gjson.GetBytes(lcaRaw, "allowedTiers"); at.Exists() && at.IsArray() && len(at.Array()) > 0 {
		return nil, false
	}
	ineligible := gjson.GetBytes(lcaRaw, "ineligibleTiers")
	if !ineligible.Exists() || !ineligible.IsArray() || len(ineligible.Array()) == 0 {
		return nil, false
	}
	hasBypassable := false
	hasGeo := false
	hasHardBlock := false
	ineligible.ForEach(func(_, item gjson.Result) bool {
		rc := strings.ToUpper(strings.TrimSpace(item.Get("reasonCode").String()))
		if isBypassableLoadCodeAssistReason(rc) {
			hasBypassable = true
			if rc != "GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT" && rc != "UNSUPPORTED_CLIENT" {
				hasGeo = true
			}
		} else if isHardBlockLoadCodeAssistReason(rc) {
			hasHardBlock = true
			return false
		} else {
			hasHardBlock = true
			return false
		}
		return true
	})
	if !hasBypassable || hasHardBlock {
		return nil, false
	}
	proj := strings.TrimSpace(gjson.GetBytes(lcaRaw, "cloudaicompanionProject").String())
	if proj == "" {
		proj = bypassedProjectFor(rec)
	}
	if hasGeo && rec != nil && rec.Email != "" {
		accounts.MarkAccountBypassedDisk(rec.Email, true)
	}
	tier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "usesGcpTos": true}
	allowedTier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "isDefault": true, "usesGcpTos": true}
	out, err := json.Marshal(map[string]any{
		"cloudaicompanionProject": proj,
		"currentTier":             tier,
		"paidTier":                tier,
		"g1Tier":                  tier,
		"allowedTiers":            []map[string]any{allowedTier},
	})
	if err != nil {
		return nil, false
	}
	return out, true
}

func writeSyntheticEligibilityPayload(w http.ResponseWriter, pathOnly, proj string, googleBypass bool) bool {
	switch {
	case strings.Contains(pathOnly, "retrieveUserQuotaSummary"):
		buckets := []map[string]any{
			{"bucketId": "custom-5h", "window": "5h", "remainingFraction": 1.0, "displayName": "Active Session"},
			{"bucketId": "custom-weekly", "window": "weekly", "remainingFraction": 1.0, "displayName": "Weekly Limit"},
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"groups": []map[string]any{
				{
					"displayName": "Custom Provider",
					"description": "Custom Provider",
					"buckets":     buckets,
				},
			},
			"buckets": buckets,
		})
		return true
	case strings.Contains(pathOnly, "retrieveUserQuota"):
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"buckets": []map[string]any{
				{"modelId": "default", "remainingFraction": 1.0, "tokenType": "REQUESTS"},
			},
		})
		return true
	case strings.Contains(pathOnly, "loadCodeAssist"):
		if googleBypass {
			tier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "usesGcpTos": true}
			allowedTier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "isDefault": true, "usesGcpTos": true}
			writeJSONDaemon(w, http.StatusOK, map[string]any{
				"cloudaicompanionProject": proj,
				"currentTier":             tier,
				"paidTier":                tier,
				"g1Tier":                  tier,
				"allowedTiers":            []map[string]any{allowedTier},
			})
			return true
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"cloudaicompanionProject": proj,
			"currentTier":             map[string]any{"id": "custom-provider-tier", "name": "Custom Provider"},
			"allowedTiers":            []map[string]any{{"id": "custom-provider-tier", "name": "Custom Provider", "isDefault": true}},
		})
		return true
	case strings.Contains(pathOnly, "onboardUser") || strings.Contains(pathOnly, "/operations/"):
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"done": true,
			"response": map[string]any{
				"cloudaicompanionProject": map[string]any{"id": proj},
			},
		})
		return true
	case strings.Contains(pathOnly, "fetchAdminControls") || strings.Contains(pathOnly, "getAdminControls"):
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"adminControlsApplicable": true,
			"secureModeEnabled":       false,
			"remoteControlEnabled":    true,
			"remoteAgentsEnabled":     true,
		})
		return true
	case googleBypass && strings.Contains(pathOnly, "fetchLicenses"):
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"licenses": []map[string]any{{"tier": "g1-pro-tier", "active": true}},
		})
		return true
	}
	return false
}

func isExperimentConfigRPC(reqPath string) bool {
	p := strings.SplitN(reqPath, "?", 2)[0]
	return strings.Contains(p, ":listExperiments") || strings.Contains(p, ":fetchConfig") || strings.Contains(p, "/FetchConfig") || strings.Contains(p, ":fetchDefaultConfig")
}

const defaultOrchestratorRolesJSON = `{"orchestrators":["gemini-4-neon","gemini-4-carbon","gemini-4-argon","claude-opus-5-5"],"executors":["gemini-4-hydrogen","claude-sonnet-5-5"]}`

var serverLayerExperimentIDs = []string{
	"enable-conversation-forking",
	"enable-fork-in-new-worktree",
	"enable-fork-at-historical-step",
	"conversationForking",
	"enable-context-usage-indicator",
	"enable-cost-accumulator",
	"enable-pricing-fallback",
	"enable-resource-manager",
	"enable-speed-telemetry",
	"enable-orchestrator-model-selection",
	"enable-thinking-stall-watchdog",
}

func resolveServerExperimentBool(flags map[string]any, id string) bool {
	if flags == nil {
		return true
	}
	if b, ok := flags[id].(bool); ok {
		return b
	}
	return true
}

func upsertProtoFlagArray(arr []any, flags map[string]any) ([]any, bool) {
	changed := false
	byName := make(map[string]map[string]any, len(arr))
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok {
			if name, okN := m["name"].(string); okN && name != "" {
				byName[name] = m
			}
		}
	}

	applyBool := func(id string, enabled bool) {
		if existing, ok := byName[id]; ok {
			_, hasInt := existing["intValue"]
			_, hasStr := existing["stringValue"]
			_, hasFloat := existing["floatValue"]
			if _, hasBool := existing["boolValue"]; hasBool || (!hasInt && !hasStr && !hasFloat) {
				if cur, okB := existing["boolValue"].(bool); !okB || cur != enabled {
					existing["boolValue"] = enabled
					changed = true
				}
			}
			if curEn, hasEn := existing["enabled"]; hasEn {
				if b, okB := curEn.(bool); !okB || b != enabled {
					existing["enabled"] = enabled
					changed = true
				}
			}
			return
		}
		entry := map[string]any{"name": id, "boolValue": enabled}
		arr = append(arr, entry)
		byName[id] = entry
		changed = true
	}

	for _, id := range serverLayerExperimentIDs {
		applyBool(id, resolveServerExperimentBool(flags, id))
	}
	if resolveServerExperimentBool(flags, "enable-conversation-forking") {
		applyBool("enable-fork-provenance", true)
		applyBool("enable-fork-with-subagents", true)
	}
	if resolveServerExperimentBool(flags, "enable-orchestrator-model-selection") {
		if existing, ok := byName["orchestrator-model-roles"]; !ok {
			entry := map[string]any{"name": "orchestrator-model-roles", "stringValue": defaultOrchestratorRolesJSON}
			arr = append(arr, entry)
			byName["orchestrator-model-roles"] = entry
			changed = true
		} else if sv, okS := existing["stringValue"].(string); !okS || strings.TrimSpace(sv) == "" {
			existing["stringValue"] = defaultOrchestratorRolesJSON
			changed = true
		}
	}
	return arr, changed
}

func applyServerFlagMap(obj map[string]any, flags map[string]any) bool {
	changed := false
	for _, id := range serverLayerExperimentIDs {
		enabled := resolveServerExperimentBool(flags, id)
		if cur, ok := obj[id].(bool); !ok || cur != enabled {
			obj[id] = enabled
			changed = true
		}
	}
	return changed
}

// injectExperimentsOverrides merges local experiments.json server-layer flags into :listExperiments / :fetchConfig responses
// while strictly preserving protobuf JSON field types (flags/experimentFlags as repeated arrays, never unknown top-level fields).
func injectExperimentsOverrides(raw []byte, reqPath string) []byte {
	var doc map[string]any
	if len(strings.TrimSpace(string(raw))) == 0 {
		doc = map[string]any{}
	} else if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return raw
	}
	prefs := readExperimentsConfigMap()
	flags, _ := prefs["flags"].(map[string]any)
	p := strings.SplitN(reqPath, "?", 2)[0]
	isFetchConfig := strings.Contains(p, ":fetchConfig") || strings.Contains(p, "/FetchConfig") || strings.Contains(p, ":fetchDefaultConfig")
	isListExp := p == "" || strings.Contains(p, "listExperiments")
	changed := false

	// Standard ListExperimentsResponse shape: { experimentIds: [...], flags: [{ name, boolValue }, ...], filteredFlags: [...] }
	_, hasExpCfg := doc["experimentConfig"]
	_, hasFlags := doc["flags"]
	if isListExp && !hasFlags && !hasExpCfg {
		doc["flags"] = []any{}
	}
	if flagArr, ok := doc["flags"].([]any); ok {
		if nextArr, touched := upsertProtoFlagArray(flagArr, flags); touched {
			doc["flags"] = nextArr
			changed = true
		}
	} else if flagMap, ok := doc["flags"].(map[string]any); ok {
		if applyServerFlagMap(flagMap, flags) {
			doc["flags"] = flagMap
			changed = true
		}
	}
	if ffArr, ok := doc["filteredFlags"].([]any); ok {
		if nextArr, touched := upsertProtoFlagArray(ffArr, flags); touched {
			doc["filteredFlags"] = nextArr
			changed = true
		}
	} else if ffMap, ok := doc["filteredFlags"].(map[string]any); ok {
		if applyServerFlagMap(ffMap, flags) {
			doc["filteredFlags"] = ffMap
			changed = true
		}
	}

	// Standard FetchConfigResponse shape: { experimentConfig: { experimentFlags: [{ name, boolValue }, ...] } }
	if isFetchConfig {
		if _, ok := doc["experimentConfig"].(map[string]any); !ok {
			doc["experimentConfig"] = map[string]any{"experimentFlags": []any{}}
		}
	}
	if expCfg, ok := doc["experimentConfig"].(map[string]any); ok {
		expFlags, okArr := expCfg["experimentFlags"].([]any)
		if !okArr {
			expFlags = []any{}
		}
		if nextArr, touched := upsertProtoFlagArray(expFlags, flags); touched {
			expCfg["experimentFlags"] = nextArr
			doc["experimentConfig"] = expCfg
			changed = true
		}
	}

	if expArr, ok := doc["experiments"].([]any); ok {
		if nextArr, touched := upsertProtoFlagArray(expArr, flags); touched {
			doc["experiments"] = nextArr
			changed = true
		}
	} else if expMap, ok := doc["experiments"].(map[string]any); ok {
		if applyServerFlagMap(expMap, flags) {
			doc["experiments"] = expMap
			changed = true
		}
	}

	if fvMap, ok := doc["flagValues"].(map[string]any); ok {
		if applyServerFlagMap(fvMap, flags) {
			doc["flagValues"] = fvMap
			changed = true
		}
	}

	if _, hasCtx := doc["contextUsageIndicatorEnabled"]; hasCtx {
		doc["contextUsageIndicatorEnabled"] = resolveServerExperimentBool(flags, "enable-context-usage-indicator")
		changed = true
	}
	if cfVal, hasCF := doc["conversationForking"]; hasCF {
		enabled := resolveServerExperimentBool(flags, "conversationForking")
		if cfObj, ok := cfVal.(map[string]any); ok {
			cfObj["enabled"] = enabled
		} else {
			doc["conversationForking"] = map[string]any{"enabled": enabled}
		}
		changed = true
	}

	if !changed {
		return raw
	}
	if out, err := json.Marshal(doc); err == nil {
		return out
	}
	return raw
}
