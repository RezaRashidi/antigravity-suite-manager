package usage

import (
	"bufio"
	"bytes"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

func effectiveTimingTS(rt RouterTimingRecord) int64 {
	if rt.EndedAt > 0 {
		return rt.EndedAt
	}
	return rt.StartedAt
}

func readRouterTimings(logsDir string) []RouterTimingRecord {
	fp := filepath.Join(logsDir, "router_timings.jsonl")
	f, err := os.Open(fp)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []RouterTimingRecord
	r := bufio.NewReaderSize(f, 32*1024)
	var overflow bytes.Buffer
	for {
		line, _, rErr := readLineReusable(r, &overflow)
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 2 {
			var rt RouterTimingRecord
			if json.Unmarshal(trimmed, &rt) == nil {
				if rt.EndedAt == 0 && rt.TS > 0 {
					rt.EndedAt = rt.TS
				}
				if rt.StartedAt == 0 && rt.EndedAt > 0 && rt.TotalMs > 0 {
					rt.StartedAt = rt.EndedAt - rt.TotalMs
				}
				out = append(out, rt)
			}
		}
		if rErr != nil {
			break
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return effectiveTimingTS(out[i]) < effectiveTimingTS(out[j])
	})
	return out
}

func appendRouterTimingIfBrainExists(brainDir, cascadeID string, rec RouterTimingRecord) bool {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" || strings.Contains(cid, "..") || strings.ContainsAny(cid, `/\`) {
		return false
	}
	logsDir := filepath.Join(brainDir, cid, ".system_generated", "logs")
	if _, err := os.Stat(filepath.Join(brainDir, cid)); err != nil {
		return false
	}
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		return false
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return false
	}
	f, err := os.OpenFile(filepath.Join(logsDir, "router_timings.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return false
	}
	_, wErr := f.Write(append(raw, '\n'))
	_ = f.Close()
	return wErr == nil
}

type timingStepCandidate struct {
	StepIndex int
	UStep     int
	TSMs      int64
	TSRaw     string
	RowInp    int
	RowCr     int
	RowOut    int
	RowThink  int
	RowModel  string
	Tools     []string
}

func timingModelFamilyKey(raw string) string {
	s := strings.ToLower(strings.TrimSpace(DisplayModelName(raw)))
	for _, fam := range []string{"hydrogen", "neon", "savant", "sol", "astra", "luna", "opus", "sonnet", "haiku", "gemini-2.5", "gemini-3", "gpt-5", "codex"} {
		if strings.Contains(s, fam) {
			return fam
		}
	}
	return s
}

func timingPairScore(step timingStepCandidate, rt RouterTimingRecord) (float64, bool) {
	if step.RowModel != "" && rt.Model != "" {
		fStep := timingModelFamilyKey(step.RowModel)
		fRT := timingModelFamilyKey(rt.Model)
		if fStep != "" && fRT != "" && fStep != fRT {
			return 0, false
		}
	}
	if step.RowOut > 0 && rt.OutputTokens > 0 {
		lo, hi := step.RowOut, rt.OutputTokens
		if lo > hi {
			lo, hi = hi, lo
		}
		if hi > lo*2+40 {
			return 0, false
		}
	}
	rtTs := effectiveTimingTS(rt)
	diff := 0.0
	if step.TSMs > 0 && rtTs > 0 {
		if rt.StartedAt > 0 && rt.EndedAt >= rt.StartedAt {
			if step.TSMs < rt.StartedAt-30000 || step.TSMs > rt.EndedAt+120000 {
				return 0, false
			}
			dStart := math.Abs(float64(step.TSMs - rt.StartedAt))
			dEnd := math.Abs(float64(step.TSMs - rt.EndedAt))
			if dStart < dEnd {
				diff = dStart
			} else {
				diff = dEnd
			}
		} else {
			d := math.Abs(float64(step.TSMs - rtTs))
			if d > 180000 {
				return 0, false
			}
			diff = d
		}
	} else if rtTs > 0 {
		diff = 5000
	}
	outDiff := math.Abs(float64(step.RowOut - rt.OutputTokens))
	return diff + outDiff*200.0, true
}

func matchAllTimings(steps []timingStepCandidate, timings []RouterTimingRecord) []RouterTimingRecord {
	assigned := make([]RouterTimingRecord, len(steps))
	if len(steps) == 0 || len(timings) == 0 {
		return assigned
	}
	type pairScore struct {
		si    int
		ti    int
		score float64
	}
	cands := make([]pairScore, 0, len(timings)*2)
	for ti, rt := range timings {
		rtTs := effectiveTimingTS(rt)
		startIdx := 0
		if len(steps) > 64 && rtTs == 0 {
			startIdx = len(steps) - 64
		}
		loTs := int64(0)
		hiTs := int64(0)
		if rtTs > 0 {
			if rt.StartedAt > 0 && rt.EndedAt >= rt.StartedAt {
				loTs = rt.StartedAt - 30000
				hiTs = rt.EndedAt + 120000
			} else {
				loTs = rtTs - 180000
				hiTs = rtTs + 180000
			}
		}
		for si := startIdx; si < len(steps); si++ {
			stTS := steps[si].TSMs
			if rtTs > 0 && stTS > 0 && (stTS < loTs || stTS > hiTs) {
				continue
			}
			if sc, ok := timingPairScore(steps[si], rt); ok {
				cands = append(cands, pairScore{si: si, ti: ti, score: sc})
			}
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].score != cands[j].score {
			return cands[i].score < cands[j].score
		}
		return cands[i].si > cands[j].si // tie-break toward latest step
	})
	usedS := make([]bool, len(steps))
	usedT := make([]bool, len(timings))
	for _, c := range cands {
		if usedS[c.si] || usedT[c.ti] {
			continue
		}
		usedS[c.si] = true
		usedT[c.ti] = true
		assigned[c.si] = timings[c.ti]
	}
	return assigned
}

func timingDecodeTokens(rt RouterTimingRecord) int {
	tok := rt.OutputTokens + rt.ThoughtsTokens
	if tok <= 0 {
		return rt.OutputTokens
	}
	return tok
}

// effectiveStreamDurationMs recovers the true post-TTFT stream duration when historical
// records dropped 2.5s gaps or subtracted server thinking pauses as stallMs.
func effectiveStreamDurationMs(rt RouterTimingRecord) int64 {
	gen := rt.GenMs
	if rt.TotalMs > rt.TTFTMs && rt.TTFTMs > 0 {
		wallStream := rt.TotalMs - rt.TTFTMs
		if rt.StallMs > 0 || (wallStream-gen) >= 2000 {
			return wallStream
		}
	} else if rt.StallMs > 0 && rt.TotalMs > rt.TTFTMs {
		return rt.TotalMs - rt.TTFTMs
	}
	return gen
}

func effectiveTotalDurationMs(rt RouterTimingRecord) int64 {
	if rt.TotalMs > 0 {
		return rt.TotalMs
	}
	eff := effectiveStreamDurationMs(rt)
	if eff > 0 || rt.TTFTMs > 0 {
		return eff + rt.TTFTMs
	}
	return 0
}

func isBufferedTimingRecord(rt RouterTimingRecord) bool {
	if rt.RateQuality == "buffered" {
		return true
	}
	effMs := effectiveStreamDurationMs(rt)
	decTok := timingDecodeTokens(rt)
	if effMs <= 0 || decTok <= 0 {
		return false
	}
	cand := float64(decTok) / (float64(effMs) / 1000.0)
	if effMs < 900 && rt.TTFTMs > effMs*3 && cand > 220.0 {
		return true
	}
	if rt.ThoughtsTokens > 0 && rt.TTFTMs > 2000 && float64(rt.TTFTMs) > float64(effMs)*1.5 && effMs < 3500 && cand > 320.0 {
		return true
	}
	return false
}

func isQualifiedDecodeTiming(rt RouterTimingRecord) bool {
	if rt.RateQuality == "outlier" || rt.RateQuality == "short" || isBufferedTimingRecord(rt) {
		return false
	}
	decTok := timingDecodeTokens(rt)
	effMs := effectiveStreamDurationMs(rt)
	if effMs < minQualifiedMs || decTok < minQualifiedTok {
		return false
	}
	return (float64(decTok) / (float64(effMs) / 1000.0)) <= maxPlausibleTPS
}

func accumulateSessionTimings(sess *ScannedSession, timings []RouterTimingRecord) {
	if sess == nil {
		return
	}
	for _, rt := range timings {
		if rt.TTFTMs > 0 {
			sess.TTFTs = append(sess.TTFTs, rt.TTFTMs)
		}
		effMs := effectiveStreamDurationMs(rt)
		tot := effectiveTotalDurationMs(rt)
		if isQualifiedDecodeTiming(rt) {
			sess.TimedOut += timingDecodeTokens(rt)
			sess.DecodeMs += effMs
			if tot > effMs {
				sess.E2EMs += tot
			} else {
				sess.E2EMs += effMs
			}
		} else if effMs > 0 {
			sess.QuarantinedCnt++
		}
		if rt.AbortReason != "" {
			sess.LastAbort = FormatAbortReason(rt.AbortReason)
		} else if rt.OutputTokens > 0 || rt.InputTokens > 0 || rt.TotalMs > 0 {
			sess.LastAbort = ""
		}
	}
}
