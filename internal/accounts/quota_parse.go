package accounts

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/tidwall/gjson"
)

type ineligibleTierInfo struct {
	ReasonCode             string
	ReasonMessage          string
	ValidationErrorMessage string
	ValidationURL          string
	ValidationURLLinkText  string
	ValidationLearnMoreURL string
	AppealURL              string
}

type loadCodeAssistInfo struct {
	Project                string
	TierID                 string
	PlanName               string
	TierType               string
	HasTier                bool
	GCPManaged             bool
	IsWorkspaceUser        bool
	ProjectValidationError string
	AvailableCredits       any
	PlanNotice             string
	PlanNoticeURL          string
	IneligibleTiers        []ineligibleTierInfo
}

func inferBucketFamilyFromText(txt string) string {
	low := strings.ToLower(txt)
	switch {
	case isImageQuotaModelID(low):
		return "image"
	case strings.Contains(low, "gemini") || strings.Contains(low, "argon"):
		return "gemini"
	case strings.Contains(low, "claude") || strings.Contains(low, "gpt") || strings.Contains(low, "oss"):
		return "claude"
	default:
		return "other"
	}
}

func inferTopLevelBucketFamily(b gjson.Result) string {
	for _, k := range []string{"family", "quotaFamily", "groupName", "modelOrAlias.model", "modelOrAlias.alias", "modelId", "model", "displayName"} {
		if v := strings.TrimSpace(b.Get(k).String()); v != "" {
			if fam := inferBucketFamilyFromText(v); fam != "other" {
				return fam
			}
		}
	}
	return "other"
}

func parseQuotaBucketItem(fam string, b gjson.Result, seen map[string]bool) (QuotaBucket, bool) {
	win := "weekly"
	winLow := strings.ToLower(b.Get("window").String())
	lblRaw := strings.TrimSpace(b.Get("displayName").String())
	lblLow := strings.ToLower(lblRaw)
	resetTime := strings.TrimSpace(b.Get("resetTime").String())
	isExplicitWeekly := strings.Contains(winLow, "week") || strings.Contains(winLow, "7d") ||
		strings.Contains(lblLow, "week") || strings.Contains(lblLow, "7d")
	if strings.Contains(winLow, "5h") || strings.Contains(winLow, "5-hour") || strings.Contains(winLow, "5 hour") ||
		strings.Contains(lblLow, "5h") || strings.Contains(lblLow, "5-hour") || strings.Contains(lblLow, "5 hour") {
		win = "5h"
	} else if !isExplicitWeekly && resetTime != "" {
		if t, err := time.Parse(time.RFC3339, resetTime); err == nil {
			rem := time.Until(t)
			if rem > 0 && rem <= 24*time.Hour {
				win = "5h"
			}
		}
	}
	fracRes := b.Get("remainingFraction")
	desc := b.Get("description").String()
	descLow := strings.ToLower(desc)
	isExhaustedDesc := strings.Contains(descLow, "limit reached") || strings.Contains(descLow, "exhausted") || strings.Contains(descLow, "refresh in")
	rawFrac := 1.0
	if fracRes.Exists() {
		rawFrac = fracRes.Float()
	} else if resetTime != "" || isExhaustedDesc {
		rawFrac = 0
	}
	if rawFrac < 0 {
		rawFrac = 0
	} else if rawFrac > 1 {
		rawFrac = 1
	}
	k := fam + ":" + win
	if seen[k] {
		return QuotaBucket{}, false
	}
	seen[k] = true
	lbl := lblRaw
	if lbl == "" {
		if win == "5h" {
			lbl = "Five Hour Limit"
		} else {
			lbl = "Weekly Limit"
		}
	}
	return QuotaBucket{
		Family:      fam,
		Window:      win,
		Fraction:    rawFrac,
		Percent:     int(rawFrac*100 + 0.5),
		Label:       lbl,
		ResetTime:   resetTime,
		Description: desc,
	}, true
}

// ParseGroupsToBuckets parses CloudCode RetrieveUserQuotaSummary groups into canonical QuotaBuckets.
func ParseGroupsToBuckets(groups []gjson.Result) []QuotaBucket {
	var out []QuotaBucket
	seen := map[string]bool{}
	for _, grp := range groups {
		fam := inferBucketFamilyFromText(grp.Get("displayName").String())
		grp.Get("buckets").ForEach(func(_, b gjson.Result) bool {
			if qb, ok := parseQuotaBucketItem(fam, b, seen); ok {
				out = append(out, qb)
			}
			return true
		})
	}
	return out
}

// ParseQuotaSummaryBuckets parses RetrieveUserQuotaSummaryResponse groups/quotaGroups and top-level buckets.
func ParseQuotaSummaryBuckets(qRaw []byte) []QuotaBucket {
	groups := gjson.GetBytes(qRaw, "groups").Array()
	if len(groups) == 0 {
		groups = gjson.GetBytes(qRaw, "quotaGroups").Array()
	}
	out := ParseGroupsToBuckets(groups)
	seen := make(map[string]bool, len(out))
	for _, b := range out {
		seen[b.Family+":"+b.Window] = true
	}
	gjson.GetBytes(qRaw, "buckets").ForEach(func(_, b gjson.Result) bool {
		fam := inferTopLevelBucketFamily(b)
		if qb, ok := parseQuotaBucketItem(fam, b, seen); ok {
			out = append(out, qb)
		}
		return true
	})
	return out
}

func parseQuotaSummaryExtras(qRaw []byte) (bankedResets any, modelAvailabilities map[string]any) {
	if br := gjson.GetBytes(qRaw, "bankedResets"); br.Exists() && br.Type != gjson.Null {
		if (!br.IsArray() && !br.IsObject()) || len(br.Array()) > 0 || len(br.Map()) > 0 {
			var parsed any
			if json.Unmarshal([]byte(br.Raw), &parsed) == nil && parsed != nil {
				bankedResets = parsed
			}
		}
	}
	ma := gjson.GetBytes(qRaw, "modelAvailabilities")
	if !ma.Exists() || ma.Type == gjson.Null {
		return bankedResets, nil
	}
	if ma.IsObject() {
		var parsed map[string]any
		if json.Unmarshal([]byte(ma.Raw), &parsed) == nil && len(parsed) > 0 {
			modelAvailabilities = parsed
		}
	} else if ma.IsArray() {
		items := ma.Array()
		if len(items) > 0 {
			summary := make(map[string]any, len(items))
			for _, it := range items {
				id := strings.TrimSpace(it.Get("modelId").String())
				if id == "" {
					id = strings.TrimSpace(it.Get("model").String())
				}
				if id == "" {
					id = strings.TrimSpace(it.Get("id").String())
				}
				if id == "" {
					continue
				}
				var val any
				if json.Unmarshal([]byte(it.Raw), &val) == nil {
					summary[id] = val
				}
			}
			if len(summary) > 0 {
				modelAvailabilities = summary
			}
		}
	}
	return bankedResets, modelAvailabilities
}

// ParseModelsToQuotaBuckets builds fallback quota buckets from /v1internal:fetchAvailableModels metadata.
func ParseModelsToQuotaBuckets(models gjson.Result) []QuotaBucket {
	type entry struct {
		frac      float64
		resetTime string
	}
	prim := map[string][]entry{}
	fb := map[string][]entry{}
	models.ForEach(func(k, m gjson.Result) bool {
		id := k.String()
		if id == "" || strings.HasSuffix(id, "-disabled") || m.Get("disabled").Bool() {
			return true
		}
		qi := m.Get("quotaInfo")
		if !qi.Exists() {
			return true
		}
		fracRes := qi.Get("remainingFraction")
		resetTS := strings.TrimSpace(qi.Get("resetTime").String())
		if !fracRes.Exists() && resetTS == "" {
			return true
		}
		frac := 0.0
		if fracRes.Exists() {
			frac = fracRes.Float()
		}
		if frac < 0 {
			frac = 0
		} else if frac > 1 {
			frac = 1
		}
		idLow := strings.ToLower(id)
		fam := "gemini"
		if isImageQuotaModelID(idLow) {
			fam = "image"
		} else if strings.Contains(idLow, "claude") || strings.Contains(idLow, "gpt") || strings.Contains(idLow, "oss") {
			fam = "claude"
		}
		ent := entry{frac: frac, resetTime: resetTS}
		if strings.HasPrefix(idLow, "tab_") || strings.HasPrefix(idLow, "chat_") {
			fb[fam] = append(fb[fam], ent)
		} else {
			prim[fam] = append(prim[fam], ent)
		}
		return true
	})

	var out []QuotaBucket
	for _, fam := range []string{"gemini", "claude", "image"} {
		list := prim[fam]
		if len(list) == 0 {
			list = fb[fam]
		}
		if len(list) == 0 {
			continue
		}
		minFrac := list[0].frac
		rt := list[0].resetTime
		for _, it := range list[1:] {
			if it.frac < minFrac {
				minFrac = it.frac
			}
			if rt == "" && it.resetTime != "" {
				rt = it.resetTime
			}
		}
		win := "weekly"
		if rt != "" {
			if t, err := time.Parse(time.RFC3339, rt); err == nil {
				rem := time.Until(t)
				if rem > 0 && rem <= 24*time.Hour {
					win = "5h"
				}
			}
		}
		lbl := "Weekly Limit"
		if win == "5h" {
			lbl = "Five Hour Limit"
		}
		out = append(out, QuotaBucket{
			Family:    fam,
			Window:    win,
			Fraction:  minFrac,
			Percent:   int(minFrac*100 + 0.5),
			Label:     lbl,
			ResetTime: rt,
		})
	}
	return out
}

func isPaidCloudCodeModel(id string, m gjson.Result) bool {
	if m.Get("paidOnly").Bool() || m.Get("requiresPaidTier").Bool() {
		return true
	}
	tierLow := strings.ToLower(m.Get("tier").String())
	if strings.Contains(tierLow, "pro") || strings.Contains(tierLow, "paid") || strings.Contains(tierLow, "ultra") {
		return true
	}
	idLow := strings.ToLower(id)
	if strings.Contains(idLow, "5-5") ||
		strings.Contains(idLow, "gemini-4-neon") ||
		strings.Contains(idLow, "gemini-4-carbon") ||
		strings.Contains(idLow, "claude-opus-4") ||
		strings.Contains(idLow, "claude-opus-5") ||
		strings.Contains(idLow, "claude-5") ||
		strings.Contains(idLow, "gemini-5") {
		return true
	}
	if strings.Contains(idLow, "hydrogen") && (strings.Contains(idLow, "high") || strings.Contains(idLow, "tiered") || strings.Contains(idLow, "pro") || strings.Contains(idLow, "ultra") || strings.Contains(idLow, "max")) {
		return true
	}
	return false
}

func classifyCloudCodeModels(raw []byte) (tierType string, modelNames, modelIDs []string, buckets []QuotaBucket) {
	models := gjson.GetBytes(raw, "models")
	if !models.Exists() {
		return "", nil, nil, nil
	}
	hasFreeNotice := false
	hasPaidModel := false
	models.ForEach(func(k, m gjson.Result) bool {
		id := k.String()
		tt := strings.ToLower(m.Get("tagTitle").String())
		td := strings.ToLower(m.Get("tagDescription").String())
		if strings.HasSuffix(id, "-disabled") || tt == "paid pro" ||
			strings.Contains(td, "not included with your current plan") ||
			strings.Contains(td, "available on paid") {
			hasFreeNotice = true
			return true
		}
		if m.Get("disabled").Bool() {
			return true
		}
		modelIDs = append(modelIDs, id)
		dn := strings.TrimSpace(m.Get("displayName").String())
		if dn == "" {
			dn = id
		}
		modelNames = append(modelNames, dn)
		if isPaidCloudCodeModel(id, m) {
			hasPaidModel = true
		}
		return true
	})
	if hasPaidModel {
		tierType = "Paid Pro"
	} else if len(modelIDs) > 0 && hasFreeNotice {
		tierType = "Free"
	} else if len(modelIDs) > 0 {
		tierType = "Free"
	}
	buckets = ParseModelsToQuotaBuckets(models)
	return
}

func mapTierIDToLabels(id, rawDesc, rawName string) (tierID, planName, tierType string) {
	tierID = strings.TrimSpace(id)
	low := strings.NewReplacer("_", "-", " ", "-").Replace(strings.ToLower(tierID))
	disp := strings.TrimSpace(rawDesc)
	if disp == "" {
		disp = strings.TrimSpace(rawName)
	}
	lowDisp := strings.ToLower(disp)
	pickPlan := func(fb string) string {
		if disp != "" && !strings.EqualFold(disp, tierID) {
			return disp
		}
		return fb
	}
	switch {
	case strings.Contains(low, "ultra-lite") || strings.Contains(lowDisp, "ultra lite"):
		return tierID, pickPlan("Google AI Ultra Lite"), "Ultra Lite"
	case strings.Contains(low, "ultra") || strings.Contains(lowDisp, "ultra"):
		return tierID, pickPlan("Google AI Ultra"), "Ultra"
	case strings.Contains(low, "g1-pro") || strings.Contains(low, "pro") || strings.Contains(low, "paid") || strings.Contains(lowDisp, "google ai pro"):
		return tierID, pickPlan("Google AI Pro"), "Paid Pro"
	case strings.Contains(low, "plus") || strings.Contains(lowDisp, "plus"):
		return tierID, pickPlan("Google AI Plus"), "Plus"
	case strings.Contains(low, "teams") || strings.Contains(low, "enterprise") || strings.Contains(lowDisp, "teams") || strings.Contains(lowDisp, "enterprise"):
		return tierID, pickPlan("Enterprise / Teams"), "Paid Pro"
	case strings.Contains(low, "free") || strings.Contains(low, "standard") || strings.Contains(low, "starter") || strings.Contains(lowDisp, "free"):
		return tierID, pickPlan("Free"), "Free"
	}
	return tierID, disp, ""
}

func parseLoadCodeAssistPlan(lcaRaw []byte) (tierID, planName, tierType string) {
	for _, prefix := range []string{"paidTier", "g1Tier", "currentTier"} {
		obj := gjson.GetBytes(lcaRaw, prefix)
		if !obj.Exists() || obj.Type == gjson.Null {
			continue
		}
		var id, desc, name string
		if obj.Type == gjson.String {
			id = obj.String()
		} else {
			id = obj.Get("id").String()
			desc = obj.Get("description").String()
			name = obj.Get("name").String()
		}
		tid, pn, tt := mapTierIDToLabels(id, desc, name)
		if tt != "" || pn != "" || tid != "" {
			return tid, pn, tt
		}
	}
	return "", "", ""
}

func parseLoadCodeAssistInfo(lcaRaw []byte) loadCodeAssistInfo {
	info := loadCodeAssistInfo{
		Project:         strings.TrimSpace(gjson.GetBytes(lcaRaw, "cloudaicompanionProject").String()),
		HasTier:         gjson.GetBytes(lcaRaw, "currentTier").Exists() || gjson.GetBytes(lcaRaw, "paidTier").Exists() || gjson.GetBytes(lcaRaw, "g1Tier").Exists(),
		GCPManaged:      gjson.GetBytes(lcaRaw, "gcpManaged").Bool(),
		IsWorkspaceUser: gjson.GetBytes(lcaRaw, "isWorkspaceUser").Bool(),
		PlanNotice:      strings.TrimSpace(gjson.GetBytes(lcaRaw, "planNotice.message").String()),
		PlanNoticeURL:   strings.TrimSpace(gjson.GetBytes(lcaRaw, "planNotice.url").String()),
	}
	info.TierID, info.PlanName, info.TierType = parseLoadCodeAssistPlan(lcaRaw)

	if pve := gjson.GetBytes(lcaRaw, "projectValidationError"); pve.Exists() && pve.Type != gjson.Null {
		if pve.Type == gjson.String {
			info.ProjectValidationError = strings.TrimSpace(pve.String())
		} else {
			for _, k := range []string{"message", "validationErrorMessage", "reasonMessage", "errorMessage"} {
				if v := strings.TrimSpace(pve.Get(k).String()); v != "" {
					info.ProjectValidationError = v
					break
				}
			}
			if info.ProjectValidationError == "" && pve.IsObject() && len(pve.Map()) > 0 {
				info.ProjectValidationError = strings.TrimSpace(pve.Raw)
			}
		}
	}
	if ac := gjson.GetBytes(lcaRaw, "availableCredits"); ac.Exists() && ac.Type != gjson.Null {
		if (!ac.IsArray() && !ac.IsObject()) || len(ac.Array()) > 0 || len(ac.Map()) > 0 {
			var parsed any
			if json.Unmarshal([]byte(ac.Raw), &parsed) == nil && parsed != nil {
				info.AvailableCredits = parsed
			}
		}
	}
	gjson.GetBytes(lcaRaw, "ineligibleTiers").ForEach(func(_, item gjson.Result) bool {
		info.IneligibleTiers = append(info.IneligibleTiers, ineligibleTierInfo{
			ReasonCode:             strings.ToUpper(strings.TrimSpace(item.Get("reasonCode").String())),
			ReasonMessage:          strings.TrimSpace(item.Get("reasonMessage").String()),
			ValidationErrorMessage: strings.TrimSpace(item.Get("validationErrorMessage").String()),
			ValidationURL:          strings.TrimSpace(item.Get("validationUrl").String()),
			ValidationURLLinkText:  strings.TrimSpace(item.Get("validationUrlLinkText").String()),
			ValidationLearnMoreURL: strings.TrimSpace(item.Get("validationLearnMoreUrl").String()),
			AppealURL:              strings.TrimSpace(item.Get("appealUrl").String()),
		})
		return true
	})
	return info
}

func classifyLoadCodeAssistTier(lcaRaw []byte) string {
	_, _, tt := parseLoadCodeAssistPlan(lcaRaw)
	return tt
}

func isGeoIneligibleReasonCode(rc string) bool {
	u := strings.ToUpper(strings.TrimSpace(rc))
	return strings.Contains(u, "UNSUPPORTED") || strings.Contains(u, "COUNTRY") ||
		strings.Contains(u, "REGION") || strings.Contains(u, "LOCATION") ||
		u == "RESTRICTED_NETWORK"
}

func hasGeoIneligibleTier(info loadCodeAssistInfo) bool {
	for _, item := range info.IneligibleTiers {
		rc := strings.ToUpper(strings.TrimSpace(item.ReasonCode))
		if strings.Contains(rc, "TOS_VIOLATION") || strings.Contains(rc, "TERMS_OF_SERVICE") {
			return false
		}
		if isGeoIneligibleReasonCode(rc) {
			return true
		}
	}
	return false
}
