package usage

import (
	"math"
	"sort"
	"strings"
	"time"
)

type rangeBounds struct {
	StartMs int64
	EndMs   int64
	Mode    string // hourly | daily
	SpanMs  int64
}

func computeRangeBounds(rangeStr, fromStr, toStr string) rangeBounds {
	now := time.Now()
	nowMs := now.UnixMilli()
	y, m, d := now.Date()
	startToday := time.Date(y, m, d, 0, 0, 0, 0, now.Location()).UnixMilli()

	switch strings.ToLower(strings.TrimSpace(rangeStr)) {
	case "today":
		span := nowMs - startToday
		if span < 3600000 {
			span = 3600000
		}
		return rangeBounds{StartMs: startToday, EndMs: nowMs, Mode: "hourly", SpanMs: span}
	case "yesterday":
		startYest := time.Date(y, m, d-1, 0, 0, 0, 0, now.Location()).UnixMilli()
		return rangeBounds{StartMs: startYest, EndMs: startToday - 1, Mode: "hourly", SpanMs: 86400000}
	case "48h":
		return rangeBounds{StartMs: nowMs - 48*3600000, EndMs: nowMs, Mode: "hourly", SpanMs: 48 * 3600000}
	case "24h", "1d":
		return rangeBounds{StartMs: nowMs - 24*3600000, EndMs: nowMs, Mode: "hourly", SpanMs: 24 * 3600000}
	case "7d", "weeklyquota":
		return rangeBounds{StartMs: nowMs - 7*86400000, EndMs: nowMs, Mode: "daily", SpanMs: 7 * 86400000}
	case "30d", "month":
		return rangeBounds{StartMs: nowMs - 30*86400000, EndMs: nowMs, Mode: "daily", SpanMs: 30 * 86400000}
	case "custom":
		var sMs, eMs int64
		if fromStr != "" {
			if t, err := time.ParseInLocation("2006-01-02", fromStr, time.Local); err == nil {
				sMs = t.UnixMilli()
			}
		}
		if toStr != "" {
			if t, err := time.ParseInLocation("2006-01-02", toStr, time.Local); err == nil {
				eMs = t.Add(24*time.Hour - time.Millisecond).UnixMilli()
			}
		}
		if sMs > 0 && eMs > 0 && eMs < sMs {
			sMs, eMs = eMs, sMs
		}
		if sMs > 0 && eMs <= 0 {
			eMs = nowMs
		}
		if sMs <= 0 && eMs > 0 {
			sMs = eMs - 7*86400000
		}
		span := int64(7 * 86400000)
		if sMs > 0 && eMs > sMs {
			span = eMs - sMs
		}
		mode := "daily"
		if span <= 72*3600000 {
			mode = "hourly"
		}
		return rangeBounds{StartMs: sMs, EndMs: eMs, Mode: mode, SpanMs: span}
	default:
		return rangeBounds{Mode: "daily"}
	}
}

type dashAgg struct {
	sessions map[string]bool
	turns    int
	inTok    int
	cacheTok int
	outTok   int
	thinkTok int
	costUsd  float64
	saveUsd  float64
	anom     int
	provider string
	display  string
	models   map[string]*dashModAgg
}

type dashModAgg struct {
	Model           string  `json:"model"`
	RawModel        string  `json:"rawModel,omitempty"`
	Turns           int     `json:"turns"`
	InputTokens     int     `json:"inputTokens"`
	CacheReadTokens int     `json:"cacheReadTokens"`
	OutputTokens    int     `json:"outputTokens"`
	ThoughtsTokens  int     `json:"thoughtsTokens,omitempty"`
	TotalTokens     int     `json:"totalTokens"`
	CacheHitPct     float64 `json:"cacheHitPct"`
	CostUSD         float64 `json:"costUsd"`
}

func addModAgg(m map[string]*dashModAgg, dispModel, rawModel string, b ScannedBucket) {
	mm := m[dispModel]
	if mm == nil {
		mm = &dashModAgg{Model: dispModel, RawModel: rawModel}
		m[dispModel] = mm
	}
	mm.Turns += b.Turns
	mm.InputTokens += b.Inp
	mm.CacheReadTokens += b.Cache
	mm.OutputTokens += b.Out
	mm.ThoughtsTokens += b.Think
	mm.CostUSD += b.Cost
}

func finalizeModList(m map[string]*dashModAgg) []dashModAgg {
	out := make([]dashModAgg, 0, len(m))
	for _, mm := range m {
		pt := mm.InputTokens + mm.CacheReadTokens
		mm.TotalTokens = pt + mm.OutputTokens
		if pt > 0 {
			mm.CacheHitPct = round1(float64(mm.CacheReadTokens) * 100.0 / float64(pt))
		}
		mm.CostUSD = round6(mm.CostUSD)
		out = append(out, *mm)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TotalTokens != out[j].TotalTokens {
			return out[i].TotalTokens > out[j].TotalTokens
		}
		return out[i].CostUSD > out[j].CostUSD
	})
	return out
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
func round6(v float64) float64 { return math.Round(v*1e6) / 1e6 }
