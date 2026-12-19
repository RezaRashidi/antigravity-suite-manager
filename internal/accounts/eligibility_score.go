package accounts

import (
	"strings"
	"time"
)

// IsAccountEligible reports whether a stored Account snapshot is healthy and not exhausted/locked.
func IsAccountEligible(a Account) bool {
	now := time.Now()
	if a.RateLimitError != nil && (a.RateLimitError.ExpiresAtMs == 0 || now.UnixMilli() < a.RateLimitError.ExpiresAtMs) {
		return false
	}
	if isStickyRestrictionStatus(a.LicenseStatus) {
		return false
	}
	if !isUnhealthyExpired(a.UnhealthyUntil, now) {
		switch a.LicenseStatus {
		case "verify_required", "auth_failed", "no_license", "exhausted", "google_blocked":
			return false
		}
	}
	return HasRemainingQuota(a)
}

// HasRemainingQuota checks whether at least one quota bucket still has remaining capacity (or no buckets tracked yet).
func HasRemainingQuota(a Account) bool {
	if len(a.Quotas) == 0 {
		return true
	}
	for _, q := range a.Quotas {
		if q.Percent > 0 || q.Fraction > 0 {
			return true
		}
	}
	return false
}

func isImageQuotaModelID(low string) bool {
	return low == "image" ||
		strings.Contains(low, "nano-banana") ||
		strings.Contains(low, "imagen") ||
		strings.Contains(low, "-image") ||
		strings.Contains(low, "_image") ||
		strings.Contains(low, "image-gen")
}

// IsModelFamilyExhausted reports whether the account's quota family for model is exhausted.
func IsModelFamilyExhausted(a Account, model string) bool {
	return familyQuotaExhausted(a, model)
}

func quotaFamilyForModel(model string) string {
	low := strings.ToLower(strings.TrimSpace(model))
	switch {
	case low == "":
		return ""
	case strings.Contains(low, "claude"):
		return "claude"
	case strings.Contains(low, "argon"):
		return "argon"
	case isImageQuotaModelID(low):
		return "image"
	case strings.Contains(low, "gemini"):
		return "gemini"
	case strings.Contains(low, "gpt") || strings.Contains(low, "codex"):
		return "codex"
	default:
		return ""
	}
}

// familyQuotaExhausted reports whether all tracked quota buckets matching model's family are at 0%.
func familyQuotaExhausted(a Account, model string) bool {
	fam := quotaFamilyForModel(model)
	if fam == "" || len(a.Quotas) == 0 {
		return false
	}
	matched := 0
	for _, q := range a.Quotas {
		qf := strings.ToLower(strings.TrimSpace(q.Family))
		if qf != fam && !strings.HasPrefix(qf, fam) {
			continue
		}
		matched++
		if q.Percent <= 0 && q.Fraction <= 0 {
			continue
		}
		if strings.EqualFold(q.Window, "weekly") {
			return false
		}
		weeklyZero := false
		for _, wq := range a.Quotas {
			if strings.EqualFold(wq.Family, q.Family) && strings.EqualFold(wq.Window, "weekly") && wq.Percent <= 0 && wq.Fraction <= 0 {
				weeklyZero = true
				break
			}
		}
		if !weeklyZero {
			return false
		}
	}
	return matched > 0
}

// ScoreAccountForSwitch ranks healthy accounts for SmartSwitch / failover (higher = better).
func ScoreAccountForSwitch(a Account) int {
	return ScoreAccountForModel(a, "")
}

// ScoreAccountForModel ranks healthy accounts with model-family quota awareness (higher = better).
func ScoreAccountForModel(a Account, model string) int {
	if !IsAccountEligible(a) {
		return -1
	}
	score := 0
	tt := strings.ToLower(strings.TrimSpace(a.TierType + " " + a.Tier + " " + a.TierID))
	switch {
	case strings.Contains(tt, "paid") || strings.Contains(tt, "pro") || strings.Contains(tt, "ultra") || strings.Contains(tt, "g1-"):
		score += 400
	case strings.Contains(tt, "codex"):
		score += 300
	case a.Provider == "google_oauth" || a.Provider == "":
		score += 200
	default:
		score += 100
	}
	if a.IsPrimary {
		score += 25
	}
	if familyQuotaExhausted(a, model) {
		score -= 250
	}
	if len(a.Quotas) > 0 {
		minPct := 100
		for _, q := range a.Quotas {
			pct := q.Percent
			if pct == 0 && q.Fraction > 0 {
				pct = int(q.Fraction * 100)
			}
			if pct < minPct {
				minPct = pct
			}
		}
		score += minPct
	} else {
		score += 50
	}
	return score
}
